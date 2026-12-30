// Sequence-number exact rewriter for transparent local KCP injection.
//
// Why this exists: we inject our own client->server KCP PUSH segments onto the
// shared session, so the server sees extra sequence numbers interleaved with the
// game client's real PUSH segments. After injecting we must rewrite:
//   - c2s PUSH sn: original client sn -> server-visible sn (strictly monotonic,
//     retransmissions of the same client sn reuse the exact same server sn);
//   - s2c ACK sn: server-visible sn -> original client sn, and DROP ACKs that
//     acknowledge an injected sn (the game client never sent those sn values);
//   - s2c una (all segments): server-side next-expected sn -> equivalent original
//     client-side next-expected sn.
//
// Mathematics used here:
// Every server-side sequence number allocated this session (both mapped real
// client segments and injections) is a hole-free contiguous integer sequence
// starting at nextServerSn = baseSrvSn. A new injection always takes nextServerSn
// (monotonically above every previously allocated server sn). A new client PUSH
// mapping also takes nextServerSn. Consequently:
//   clientCliSn(srvSn) = srvSn - countInjectedBelow(srvSn)
// holds exactly for any server-visible sn belonging to a real client segment,
// and client-equivalent una(srvUna) = srvUna - countInjectedBelow(srvUna).
// History is bounded by sliding a pruning watermark forward on cumulative una.

import { parseSegments, SEG_HEADER_SIZE, CMD_PUSH, CMD_ACK } from './kcp.js';

// 32-bit sequence comparison (RFC 1982 serial arithmetic).
export function seqLess(a, b) {
  const ua = a >>> 0, ub = b >>> 0;
  if (ua === ub) return false;
  return (((ua - ub) >>> 0) & 0x80000000) !== 0;
}
export function seqMax(a, b) { return seqLess(a, b) ? (b >>> 0) : (a >>> 0); }

export class KcpSnRewriter {
  constructor(opts = {}) {
    this.windowKeep = Number.isInteger(opts.windowKeep) ? opts.windowKeep : 4096;
    this.mapCap = Number.isInteger(opts.mapCap) ? opts.mapCap : 32768;
    this.stats = {
      clientRewritten: 0,
      clientMapHits: 0,
      injectedAllocated: 0,
      acksDroppedInjected: 0,
      acksDroppedStale: 0,
      acksMapped: 0,
      acksDroppedUnmapped: 0,
      resets: 0,
    };
    this.reset(false);
  }

  reset(countAsReset = true) {
    if (countAsReset) this.stats.resets += 1;
    this.conv = null;
    this.token = null;
    this.nextServerSn = null;         // next unallocated server-side sn
    this.baseClientSn = null;         // smallest client PUSH sn seen this session
    this.maxMappedCliSn = null;       // highest original client PUSH sn mapped
    this.c2sMap = new Map();          // cliSn (u32) -> srvSn (u32)
    this.srvToCli = new Map();        // srvSn (u32) -> cliSn (u32) exact inverse for ACK mapping
    this.injectedSet = new Set();     // active injection srvSn values (fast membership)
    this.injTail = [];               // sorted active injection srvSn values (head pointer)
    this.injHead = 0;
    this.prunedInjCount = 0;         // count of pruned injections below watermarkSrv
    this.watermarkSrv = 0;           // lower server-side bound of pruning window
    this.hasWatermark = false;
    this.maxServerUna = null;        // highest server una observed
    this.lastClientUna = null;       // monotonic clamp for client una sent back
    this.openFragExpected = new Set(); // client PUSH sn values that are continuation fragments not yet mapped
    this.lastFragProgressAt = 0;
    this.cliCursor = null;            // next client cliSn awaiting first mapping (strict ascending order)
    this.deferredClient = new Map();  // cliSn -> raw segment Buffer for new sns ahead of cliCursor
  }

  _activeLen() { return this.injTail.length - this.injHead; }

  _activeLowerBound(value) {
    // Binary search first index >= value within injTail[injHead..end].
    let lo = this.injHead, hi = this.injTail.length;
    const target = value >>> 0;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (seqLess(this.injTail[mid], target)) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  _countInjectedBelow(srvSn) {
    const x = srvSn >>> 0;
    if (this.hasWatermark && seqLess(x, this.watermarkSrv)) {
      // Below watermark: caller handles via policy; return pruned count as floor.
      return this.prunedInjCount;
    }
    const idx = this._activeLowerBound(x);
    return this.prunedInjCount + (idx - this.injHead);
  }

  _isKnownOrWindowInjection(srvSn) {
    if (this.injectedSet.has(srvSn)) return true;
    return false;
  }

  _compactHistory() {
    if (this.injHead > 4096 && this.injHead > this.injTail.length >>> 1) {
      this.injTail = this.injTail.slice(this.injHead);
      this.injHead = 0;
    }
    if (this.c2sMap.size > this.mapCap) {
      const excess = this.c2sMap.size - this.mapCap;
      const it = this.c2sMap.keys();
      for (let i = 0; i < excess; i += 1) {
        const k = it.next().value;
        if (k === undefined) break;
        const v = this.c2sMap.get(k);
        this.c2sMap.delete(k);
        if (v !== undefined) this.srvToCli.delete(v);
      }
    }
  }

  noteServerUna(una) {
    const u = una >>> 0;
    if (this.maxServerUna === null || seqLess(this.maxServerUna, u)) this.maxServerUna = u;
    if (this.nextServerSn !== null && !this.hasWatermark) {
      this.watermarkSrv = Math.max(0, this.nextServerSn - this.windowKeep);
      this.hasWatermark = true;
    }
    this._advanceWatermark();
  }

  _advanceWatermark() {
    if (!this.hasWatermark || this.maxServerUna === null || this.nextServerSn === null) return;
    // Target watermark: keep at least windowKeep sequence numbers below nextServerSn
    // AND at least 256 numbers below highest una for late in-flight ACKs.
    const keepBehindNext = Math.max(0, this.nextServerSn - this.windowKeep);
    if (keepBehindNext <= this.watermarkSrv) return;
    const target = keepBehindNext;
    // Move injections below target from head into prunedInjCount.
    while (this.injHead < this.injTail.length && seqLess(this.injTail[this.injHead], target)) {
      const s = this.injTail[this.injHead];
      this.injectedSet.delete(s);
      this.prunedInjCount += 1;
      this.injHead += 1;
    }
    this.watermarkSrv = target;
    // Prune old client mappings below target so Maps stay bounded.
    if (this.c2sMap.size > 256) {
      if (this.lastClientUna !== null) {
        for (const [cliSn, srvSn] of this.c2sMap) {
          if (seqLess(cliSn, this.lastClientUna)) { this.c2sMap.delete(cliSn); this.srvToCli.delete(srvSn); }
        }
      }
    }
    this._compactHistory();
  }

  // True while a multi-fragment client message has continuation fragments not yet mapped.
  // Callers MUST hold queued injections while this is true so an injected PUSH
  // never lands between fragments (frg) of one logical KCP message.
  hasOpenFragmentGroup() {
    return this.openFragExpected.size > 0;
  }

  // True while new client segments ahead of the mapping cursor are buffered.
  hasDeferredClient() {
    return this.deferredClient.size > 0;
  }

  // Drop a fragment-group hold that has not progressed for maxAgeMs (abandoned
  // message). Returns true when the hold was cleared.
  expireStaleFragments(maxAgeMs = 500) {
    if (!this.openFragExpected.size) return false;
    if (Date.now() - this.lastFragProgressAt < maxAgeMs) return false;
    this.stats.fragHoldsExpired = (this.stats.fragHoldsExpired || 0) + 1;
    this.openFragExpected.clear();
    return true;
  }

  noteConv(conv, token) {
    const c = conv >>> 0;
    if (this.conv !== null && this.conv !== c) this.reset(true);
    this.conv = c;
    if (token !== undefined && token !== null) this.token = token >>> 0;
  }

  _ensureNextServerSn(fromSn, isClientBase = true) {
    if (this.nextServerSn === null) {
      this.nextServerSn = fromSn >>> 0;
      if (isClientBase) this.baseClientSn = fromSn >>> 0;
      if (!this.hasWatermark) {
        this.watermarkSrv = Math.max(0, this.nextServerSn - this.windowKeep);
        this.hasWatermark = true;
      }
    }
  }

  _mapNewClientSn(cliSn) {
    const srvSn = this.nextServerSn >>> 0;
    this.nextServerSn = (this.nextServerSn + 1) >>> 0;
    this.c2sMap.set(cliSn, srvSn);
    this.srvToCli.set(srvSn, cliSn);
    if (this.baseClientSn === null || seqLess(cliSn, this.baseClientSn)) this.baseClientSn = cliSn;
    if (this.maxMappedCliSn === null || seqLess(this.maxMappedCliSn, cliSn)) this.maxMappedCliSn = cliSn;
    return srvSn;
  }

  // Track continuation fragment sns expected by seg.frg (KCP frg = remaining fragments after this one).
  // Only called for FIRST mappings; retransmissions must not re-arm the set.
  _noteMappedSeg(cliSn, frg) {
    const sn = cliSn >>> 0;
    this.openFragExpected.delete(sn);
    if (frg > 0 && frg <= 256) {
      for (let k = 1; k <= frg; k += 1) {
        const contSn = (sn + k) >>> 0;
        if (!this.c2sMap.has(contSn)) this.openFragExpected.add(contSn);
      }
      this.lastFragProgressAt = Date.now();
    } else if (frg === 0 && this.openFragExpected.size > 0) {
      this.lastFragProgressAt = Date.now();
    }
  }

  // Rewrite c2s datagram: assign server-visible sn to each real client PUSH.
  // New client sns are mapped strictly in ascending cliSn order: a first-seen
  // segment ahead of the cursor is held (deferred) and released once the gap
  // fills, so a fragmented KCP message always keeps contiguous server sns even
  // if UDP reorders its fragments. Returns null when nothing is ready to send.
  rewriteClient(payload) {
    if (!payload || payload.length < SEG_HEADER_SIZE) return payload;
    const { segments } = parseSegments(payload);
    if (!segments.length) return payload;
    this.noteConv(segments[0].conv, segments[0].token);
    const pushSegs = segments.filter((s) => s.cmd === CMD_PUSH);
    if (!pushSegs.length) return payload;
    if (this.baseClientSn === null) {
      let minSn = pushSegs[0].sn >>> 0;
      for (const s of pushSegs) { const v = s.sn >>> 0; if (seqLess(v, minSn)) minSn = v; }
      this.baseClientSn = minSn;
      this.cliCursor = minSn;
      if (this.nextServerSn === null || seqLess(this.nextServerSn, minSn)) this.nextServerSn = minSn;
      if (!this.hasWatermark) {
        this.watermarkSrv = Math.max(0, this.nextServerSn - this.windowKeep);
        this.hasWatermark = true;
      }
    }
    if (this.cliCursor === null) this.cliCursor = this.baseClientSn >>> 0;
    if (this.cliCursor === null) {
      this.cliCursor = this.baseClientSn !== null ? (this.baseClientSn >>> 0) : (pushSegs[0].sn >>> 0);
    }
    const dropPos = new Set();
    const released = [];
    for (const seg of pushSegs) {
      const cliSn = seg.sn >>> 0;
      if (this.c2sMap.has(cliSn)) continue;
      if (cliSn !== this.cliCursor && seqLess(this.cliCursor, cliSn)) {
        if (!this.deferredClient.has(cliSn)) {
          this.deferredClient.set(cliSn, Buffer.from(payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len)));
          this.stats.clientDeferred = (this.stats.clientDeferred || 0) + 1;
        }
        dropPos.add(seg.pos);
      }
    }
    const mappedHere = new Map();
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const seg of pushSegs) {
        const cliSn = seg.sn >>> 0;
        if (dropPos.has(seg.pos) || this.c2sMap.has(cliSn) || mappedHere.has(seg.pos)) continue;
        if (cliSn === this.cliCursor) {
          const srvSn = this._mapNewClientSn(cliSn);
          mappedHere.set(seg.pos, srvSn);
          this._noteMappedSeg(cliSn, seg.frg);
          this.cliCursor = (this.cliCursor + 1) >>> 0;
          progressed = true;
        }
      }
      while (this.deferredClient.has(this.cliCursor)) {
        const cliSn = this.cliCursor;
        const raw = this.deferredClient.get(cliSn);
        this.deferredClient.delete(cliSn);
        const srvSn = this._mapNewClientSn(cliSn);
        const segBuf = Buffer.from(raw);
        segBuf.writeUInt32LE(srvSn >>> 0, 16);
        this._noteMappedSeg(cliSn, segBuf[9]);
        released.push(segBuf);
        this.stats.clientReleased = (this.stats.clientReleased || 0) + 1;
        this.cliCursor = (this.cliCursor + 1) >>> 0;
        progressed = true;
      }
    }
    for (const seg of pushSegs) {
      const cliSn = seg.sn >>> 0;
      if (dropPos.has(seg.pos) || this.c2sMap.has(cliSn) || mappedHere.has(seg.pos)) continue;
      const srvSn = this._mapNewClientSn(cliSn);
      mappedHere.set(seg.pos, srvSn);
      this._noteMappedSeg(cliSn, seg.frg);
      this.stats.clientLateBelowCursor = (this.stats.clientLateBelowCursor || 0) + 1;
    }
    let changed = dropPos.size > 0 || released.length > 0;
    const kept = [];
    for (const seg of segments) {
      if (dropPos.has(seg.pos)) continue;
      let buf = payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len);
      let newSrv = null;
      if (seg.cmd === CMD_PUSH) {
        const cliSn = seg.sn >>> 0;
        if (mappedHere.has(seg.pos)) newSrv = mappedHere.get(seg.pos);
        else if (this.c2sMap.has(cliSn)) { newSrv = this.c2sMap.get(cliSn); this.stats.clientMapHits += 1; }
      }
      if (newSrv !== null && newSrv !== (seg.sn >>> 0)) {
        const copy = Buffer.from(buf);
        copy.writeUInt32LE(newSrv >>> 0, 16);
        buf = copy;
        this.stats.clientRewritten += 1;
        changed = true;
      }
      kept.push(buf);
    }
    const parts = kept.concat(released);
    if (!parts.length) return null;
    if (!changed) return payload;
    return Buffer.concat(parts);
  }

  // Timeout fallback for the relay: release all deferred new segments in
  // ascending cliSn order, skipping any missing gap, and advance the cursor.
  flushDeferredClient() {
    if (!this.deferredClient.size) return null;
    const sns = [...this.deferredClient.keys()].sort((a, b) => (seqLess(a, b) ? -1 : 1));
    const parts = [];
    for (const cliSn of sns) {
      const raw = this.deferredClient.get(cliSn);
      this.deferredClient.delete(cliSn);
      const srvSn = this._mapNewClientSn(cliSn);
      const segBuf = Buffer.from(raw);
      segBuf.writeUInt32LE(srvSn >>> 0, 16);
      this._noteMappedSeg(cliSn, segBuf[9]);
      parts.push(segBuf);
    }
    const maxSn = sns[sns.length - 1] >>> 0;
    if (this.cliCursor === null || seqLess(this.cliCursor, maxSn)) this.cliCursor = (maxSn + 1) >>> 0;
    this.stats.clientFlushed = (this.stats.clientFlushed || 0) + sns.length;
    return parts.length ? Buffer.concat(parts) : null;
  }

  // Allocate the next injection sn (caller builds segment headers around it).
  allocateInjectSn() {
    this._ensureNextServerSn(0, false);
    const sn = this.nextServerSn >>> 0;
    this.nextServerSn = (this.nextServerSn + 1) >>> 0;
    this.injectedSet.add(sn);
    this.injTail.push(sn);
    this.stats.injectedAllocated += 1;
    return sn;
  }

  // Rewrite s2c datagram: map ACK sn and una, drop ACKs for injections/stale seqs.
  // Returns null when nothing remains to send (e.g. pure injected ACKs removed).
  rewriteServer(payload) {
    if (!payload || payload.length < SEG_HEADER_SIZE) return payload;
    const { segments } = parseSegments(payload);
    if (!segments.length) return payload;
    this.noteConv(segments[0].conv, segments[0].token);
    for (const seg of segments) this.noteServerUna(seg.una);

    const parts = [];
    let changed = false;
    const fallbackCliFloor = this.lastClientUna !== null ? this.lastClientUna : (this.baseClientSn !== null ? this.baseClientSn : 0);

    for (const seg of segments) {
      let segBuf = Buffer.from(payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len));
      let segChanged = false;

      if (seg.cmd === CMD_ACK) {
        const srvSn = seg.sn >>> 0;
        const isInjected = this.injectedSet.has(srvSn);
        const belowWatermark = this.hasWatermark && srvSn < this.watermarkSrv;
        if (isInjected) {
          this.stats.acksDroppedInjected += 1;
          changed = true;
          continue; // ACK acknowledges an injected segment client never sent
        }
        if (belowWatermark) {
          this.stats.acksDroppedStale += 1;
          changed = true;
          continue; // below watermark already cumulatively acked via una
        }
        const cliMapped = this.srvToCli.get(srvSn);
        if (cliMapped === undefined) {
          // Unmapped ACK (unknown or pruned segment): dropping an ACK is always safe in KCP
          // because the peer retransmits or already covered it via cumulative una.
          this.stats.acksDroppedUnmapped += 1;
          changed = true;
          continue;
        }
        const cliSn = cliMapped >>> 0;
        const floor = this.lastClientUna !== null ? this.lastClientUna : (this.baseClientSn !== null ? this.baseClientSn : 0);
        if (seqLess(cliSn, floor)) {
          this.stats.acksDroppedStale += 1;
          changed = true;
          continue;
        }
        if (cliSn !== srvSn) {
          segBuf.writeUInt32LE(cliSn, 16);
          segChanged = true;
        }
        this.stats.acksMapped += 1;
      }
      // Adjust una on all segments: advance cumulative client acknowledgement
      // from lastClientUna while each next client sn maps to a server sn below srvUna.
      // Exact for arbitrary mapping arrival order, holes, tail allocations, fragments.
      if (seg.cmd === CMD_ACK || seg.cmd === CMD_PUSH || seg.cmd === 0x53 || seg.cmd === 0x54) {
        if (this.baseClientSn === null && this.lastClientUna === null) {
          // No client sequence space observed yet: nothing was mapped, server and
          // client sn spaces are identical, so leave una untouched.
        } else {
        let srvUna = seg.una >>> 0;
        if (this.maxServerUna !== null && seqLess(srvUna, this.maxServerUna)) srvUna = this.maxServerUna;
        let clientUna = this.lastClientUna !== null ? this.lastClientUna : (this.baseClientSn !== null ? this.baseClientSn : 0);
        clientUna >>>= 0;
        let guard = 0;
        while (guard < 65536) {
          const mappedSrv = this.c2sMap.get(clientUna);
          if (mappedSrv === undefined || !seqLess(mappedSrv, srvUna)) break;
          clientUna = (clientUna + 1) >>> 0;
          guard += 1;
        }
        this.lastClientUna = clientUna >>> 0;
        if (clientUna !== (seg.una >>> 0)) {
          if (!segChanged) segBuf = Buffer.from(segBuf);
          segBuf.writeUInt32LE(clientUna >>> 0, 20);
          segChanged = true;
        }
        }
      }
      void fallbackCliFloor;
      if (segChanged) {
        parts.push(segBuf);
        changed = true;
      } else {
        parts.push(Buffer.from(payload.subarray(seg.pos, seg.pos + SEG_HEADER_SIZE + seg.len)));
      }
    }

    if (!parts.length) return null;
    if (!changed) return payload;
    return Buffer.concat(parts);
  }

  snapshotStats() {
    return {
      ...this.stats,
      trackedClientMaps: this.c2sMap.size, inverseClientMaps: this.srvToCli.size,
      activeInjections: this._activeLen(),
      activeInjectSetSize: this.injectedSet.size,
      prunedInjCount: this.prunedInjCount,
      historyArrayLen: this.injTail.length,
    };
  }
}
