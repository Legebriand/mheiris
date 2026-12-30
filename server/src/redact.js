// Redaction for support reports and logs: removes access tokens, keys, account
// identifiers and user profile names before a report is shared with anyone.
import fs from 'node:fs';

export const REDACT_RULES = [
  { name: 'web-token-hash', re: /(#t=)[0-9a-fA-F]{16,}/g, rep: '$1[REDACTED]' },
  { name: 'bearer', re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, rep: '$1[REDACTED]' },
  { name: 'json-secret', re: /("(?:token|key|key1|key2|secret|password|authorization|tunnelToken|authToken)"\s*:\s*")[^"]*(")/gi, rep: '$1[REDACTED]$2' },
  { name: 'kv-secret', re: /\b(token|key1|key2|secret|password)=([^\s&"']+)/gi, rep: '$1=[REDACTED]' },
  { name: 'json-identity', re: /("(?:playerUid|playerGuid|uid|userId|userUid|userSessionId|account|playerName)"\s*:\s*)("?)([^",}\s]+)\2/gi, rep: '$1$2[REDACTED]$2' },
  { name: 'kv-identity', re: /\b(uid|userId|userUid|playerUid|playerGuid|playerName)=([^\s,;]+)/gi, rep: '$1=[REDACTED]' },
  { name: 'long-hex', re: /\b[0-9a-fA-F]{32,}\b/g, rep: '[REDACTED_HEX]' },
  { name: 'long-b64', re: /[A-Za-z0-9+/]{40,}={0,2}/g, rep: '[REDACTED_B64]' },
  { name: 'user-path', re: /([A-Za-z]:\\Users\\)[^\\\s"']+/gi, rep: '$1[USER]' },
];

export function redactText(text, opts = {}) {
  let out = String(text === undefined || text === null ? '' : text);
  const hits = {};
  const rules = Array.isArray(opts.rules) ? opts.rules : REDACT_RULES;
  for (const rule of rules) {
    let count = 0;
    out = out.replace(rule.re, (...args) => {
      count += 1;
      const rep = rule.rep;
      if (typeof rep === 'function') return rep(...args);
      if (rep.includes('$1')) {
        let result = rep;
        for (let i = args.length - 2; i >= 1; i -= 1) {
          if (typeof args[i] === 'string') result = result.split('$' + i).join(args[i]);
        }
        return result;
      }
      return rep;
    });
    if (count) hits[rule.name] = count;
  }
  const totalHits = Object.values(hits).reduce((a, b) => a + b, 0);
  return { text: out, hits, totalHits };
}

export function redactReportFile(inFile, outFile = inFile) {
  const raw = fs.readFileSync(inFile, 'utf8');
  const result = redactText(raw);
  fs.writeFileSync(outFile, result.text, 'utf8');
  return { out: outFile, hits: result.hits, totalHits: result.totalHits, changed: result.totalHits > 0 };
}
