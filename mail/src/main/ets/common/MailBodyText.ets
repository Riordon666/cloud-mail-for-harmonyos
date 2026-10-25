// Conversion for the plain-text composer, not an HTML sanitizer or renderer.
export class MailBodyText {
  static fromHtml(html: string): string {
    let text: string = html.replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<br\b[^>]*>/gi, '\n')
      .replace(/<\/(p|div|tr|h[1-6]|li|blockquote|section|article)\s*>/gi, '\n')
      .replace(/<\/(td|th)\s*>/gi, '\t')
      .replace(/<[^>]*>/g, '')
    text = text.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (entity: string, number: string): string => {
      const value: number = number.toLowerCase().startsWith('x') ? parseInt(number.substring(1), 16) : parseInt(number, 10)
      return Number.isFinite(value) && value > 0 && value <= 0x10ffff && !(value >= 0xd800 && value <= 0xdfff) ?
        String.fromCodePoint(value) : entity
    })
    return text.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&apos;/gi, "'").replace(/&amp;/gi, '&')
      .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  }
}
