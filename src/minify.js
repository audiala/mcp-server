/**
 * Lightweight, zero-dependency HTML/CSS/JS minifier for static inline Worker
 * payloads (`src/widget.js` card and `src/index.js` landing page). Runs once
 * at Worker isolate startup; preserves `<pre>` blocks, string literals, and
 * regex literals untouched.
 */

export function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,>~])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

export function minifyJs(js) {
  const tokens = [];
  let codeBuf = "";
  let i = 0;
  const n = js.length;
  const flushCode = () => {
    if (codeBuf) {
      tokens.push({ raw: false, text: codeBuf });
      codeBuf = "";
    }
  };

  while (i < n) {
    const ch = js[i];
    const next = js[i + 1];
    if (ch === '"' || ch === "'") {
      flushCode();
      let lit = ch;
      i++;
      while (i < n) {
        const c = js[i++];
        lit += c;
        if (c === "\\" && i < n) lit += js[i++];
        else if (c === ch) break;
      }
      tokens.push({ raw: true, text: lit });
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < n && js[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(js[i] === "*" && js[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "/") {
      const prevAll = (codeBuf || (tokens.length ? tokens[tokens.length - 1].text : "")).trimEnd();
      const prev = prevAll.slice(-1);
      if ("=(:,[!&|?;{}+-".includes(prev) || /\breturn$/.test(prevAll)) {
        flushCode();
        let lit = ch;
        i++;
        let inClass = false;
        while (i < n) {
          const c = js[i++];
          lit += c;
          if (c === "\\" && i < n) lit += js[i++];
          else if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) break;
        }
        tokens.push({ raw: true, text: lit });
        continue;
      }
    }
    codeBuf += ch;
    i++;
  }
  flushCode();

  return tokens
    .map((tok, idx) => {
      if (tok.raw) return tok.text;
      const hadTrailingSpace = /[ \t]$/.test(tok.text);
      const hadLeadingSpace = /^[ \t]/.test(tok.text);
      let s = tok.text
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join("\n");
      // Remove newlines around punctuation that never triggers ASI.
      s = s.replace(/([;,{(\[?:&|])\n/g, "$1");
      s = s.replace(/\n([}\])?:.,;])/g, "$1");
      s = s.replace(/[ \t]+/g, " ");
      s = s.replace(/ ?([{}()\[\];,:?!=<>|&*]) ?/g, "$1");
      s = s.replace(/([a-zA-Z0-9_$]) ([+\-]) (?![+\-])/g, "$1$2");
      // Preserve a separating space if a keyword/identifier borders a string/regex literal.
      if (hadLeadingSpace && idx > 0 && tokens[idx - 1].raw && /^[a-zA-Z0-9_$]/.test(s)) {
        s = " " + s;
      }
      if (hadTrailingSpace && idx + 1 < tokens.length && tokens[idx + 1].raw && /[a-zA-Z0-9_$]$/.test(s)) {
        s = s + " ";
      }
      return s;
    })
    .join("")
    .trim();
}

export function minifyHtmlDoc(html) {
  const pres = [];
  let work = html.replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/g, (m) => {
    pres.push(m);
    return `__PRE_${pres.length - 1}__`;
  });
  work = work
    .replace(/<style>([\s\S]*?)<\/style>/g, (_, css) => `<style>${minifyCss(css)}</style>`)
    .replace(/<script>([\s\S]*?)<\/script>/g, (_, js) => `<script>${minifyJs(js)}</script>`)
    .replace(/>\s+</g, "><")
    .replace(/\n\s+/g, " ")
    .trim();
  return work.replace(/__PRE_(\d+)__/g, (_, idx) => pres[Number(idx)]);
}
