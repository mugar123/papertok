import type { MathCheck } from './latex-passage-blocks.ts';

type Temml = typeof import('temml').default;

declare global {
  interface Window { temml?: Temml }
}

let temmlModule: Temml | null = null;
let temmlPromise: Promise<Temml | null> | null = null;

/** The loaded library, or null while it is still on its way. */
export function getTemml() {
  return temmlModule;
}

export function loadTemml() {
  temmlPromise ??= Promise.all([
    import('temml/dist/temml.min.js?url').then(({ default: url }) => new Promise<Temml>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => (window.temml ? resolve(window.temml) : reject(new Error('Temml did not define itself')));
      script.onerror = reject;
      document.head.append(script);
    })),
    import('temml/dist/Temml-Local.css').catch(() => null),
  ])
    .then(([module]) => (temmlModule = module))
    .catch(() => {
      temmlPromise = null;
      return null;
    });
  return temmlPromise;
}

/** A formula's MathML, or null when it links to or names an equation, which the source's own MathML resolves. */
export function temmlMarkup(temml: Temml, tex: string, display: boolean, macros?: Record<string, string>): string | null {
  // Clone macros per call: Temml clears the object's prototype, which breaks KaTeX if shared.
  const html = temml.renderToString(tex, {
    displayMode: display,
    throwOnError: true,
    strict: false,
    trust: false,
    ...(macros ? { macros: { ...macros } } : {}),
  });
  return /class="tml-ref| id="/.test(html) ? null : html;
}

/** The command or construct a Temml error names, for the refusal's token. */
function mathErrorToken(message: string) {
  const named = /(?:Undefined control sequence|Unsupported function name):\s*(\\[A-Za-z@]+|\\\S)|No such environment:\s*([A-Za-z*]+)|Invalid delimiter '([^']+)'|Unknown column alignment|Expected '([^']+)'/.exec(message);
  if (named) return named[1] || named[2] || named[3] || named[4] || 'math-error';
  return (message || 'math-error').replace(/^Temml parse error:\s*|^ParseError:\s*/i, '').replace(/\s+at position \d+:[\s\S]*/, '').trim().slice(0, 48);
}

/** Whether a formula renders as the Reader would render it: a passage with one that does not is not composed. */
export function temmlFormulaCheck(temml: Temml): MathCheck {
  return (tex, display, mathMacros) => {
    let html: string | null;
    try {
      html = temmlMarkup(temml, tex, display, mathMacros);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: 'math-render', token: mathErrorToken(message), detail: message.slice(0, 80) };
    }
    return html === null ? { ok: false, reason: 'math-declined', token: 'tml-ref/id', detail: tex.slice(0, 60) } : { ok: true };
  };
}
