import type { ReactNode } from 'react'

/**
 * A small markdown renderer for model output on the Outputs page.
 *
 * It builds React elements, never an HTML string, so every character of model
 * text reaches the DOM as a text node and React does the escaping. That is the
 * "escape first, then format" rule taken to its end: there is no innerHTML path
 * here for a stray `<img onerror>` to ride. Links are rendered as plain text on
 * purpose — the page has nowhere it should navigate to.
 *
 * Covers what replies actually contain: fenced code, headings, bullet and
 * numbered lists, quotes, rules, paragraphs, and inline `code`, **bold** and
 * *italic*. Anything else shows as the text it is.
 */

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|_[^_\n]+_)/g

function inline(text: string, key: string): ReactNode[] {
  return text.split(INLINE).map((part, i) => {
    const k = `${key}-${i}`
    if (!part) return null
    if (part.startsWith('`') && part.endsWith('`') && part.length > 2)
      return <code key={k}>{part.slice(1, -1)}</code>
    if ((part.startsWith('**') && part.endsWith('**')) || (part.startsWith('__') && part.endsWith('__')))
      return part.length > 4 ? <strong key={k}>{part.slice(2, -2)}</strong> : part
    if ((part.startsWith('*') && part.endsWith('*')) || (part.startsWith('_') && part.endsWith('_')))
      return part.length > 2 ? <em key={k}>{part.slice(1, -1)}</em> : part
    return part
  })
}

type Block =
  | { kind: 'code'; lang: string; text: string }
  | { kind: 'h'; level: number; text: string }
  | { kind: 'ul' | 'ol'; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'hr' }
  | { kind: 'p'; text: string }

function parse(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fence = /^\s*```\s*([\w+-]*)/.exec(line)
    if (fence) {
      const body: string[] = []
      i++
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++])
      i++ // closing fence (or end of text for an unterminated block)
      out.push({ kind: 'code', lang: fence[1], text: body.join('\n') })
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line)
    if (h) {
      out.push({ kind: 'h', level: h[1].length, text: h[2] })
      i++
      continue
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push({ kind: 'hr' })
      i++
      continue
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line)
      const re = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/
      const items: string[] = []
      while (i < lines.length && re.test(lines[i])) items.push(lines[i++].replace(re, ''))
      out.push({ kind: ordered ? 'ol' : 'ul', items })
      continue
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''))
      out.push({ kind: 'quote', text: body.join('\n') })
      continue
    }
    const body: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*```/.test(lines[i]) &&
      !/^#{1,6}\s/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*>/.test(lines[i])
    )
      body.push(lines[i++])
    out.push({ kind: 'p', text: body.join('\n') })
  }
  return out
}

function withBreaks(text: string, key: string): ReactNode[] {
  return text.split('\n').flatMap((l, i) => (i ? [<br key={`${key}-br${i}`} />, ...inline(l, `${key}-${i}`)] : inline(l, `${key}-${i}`)))
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = parse(text)
  return (
    <div className={className ? `md ${className}` : 'md'}>
      {blocks.map((b, i) => {
        const k = `b${i}`
        switch (b.kind) {
          case 'code':
            return (
              <pre key={k} className="md-code" data-lang={b.lang || undefined}>
                <code>{b.text}</code>
              </pre>
            )
          case 'h': {
            const Tag = (`h${Math.min(b.level + 2, 6)}`) as 'h3' | 'h4' | 'h5' | 'h6'
            return <Tag key={k}>{inline(b.text, k)}</Tag>
          }
          case 'ul':
            return <ul key={k}>{b.items.map((it, j) => <li key={j}>{inline(it, `${k}-${j}`)}</li>)}</ul>
          case 'ol':
            return <ol key={k}>{b.items.map((it, j) => <li key={j}>{inline(it, `${k}-${j}`)}</li>)}</ol>
          case 'quote':
            return <blockquote key={k}>{withBreaks(b.text, k)}</blockquote>
          case 'hr':
            return <hr key={k} />
          default:
            return <p key={k}>{withBreaks(b.text, k)}</p>
        }
      })}
    </div>
  )
}
