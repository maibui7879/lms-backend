import sanitizeHtml from 'sanitize-html';

/** Preserve only bounded positive integers, never arbitrary CSS/layout data. */
function tableCell(tagName: string, attribs: Record<string, string>) {
  const attributes = { ...attribs };
  for (const name of ['colspan', 'rowspan']) {
    const value = attributes[name];
    if (value === undefined) continue;
    if (!/^\d{1,3}$/.test(value) || Number(value) < 1 || Number(value) > 100)
      delete attributes[name];
    else attributes[name] = String(Number(value));
  }
  return { tagName, attribs: attributes };
}

/** Only HTTP(S) media/links; no scripts, inline styles or event attributes. */
export function sanitizeRichText(body: string): string {
  return sanitizeHtml(body, {
    allowedTags: [
      'p',
      'br',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'span',
      'dl',
      'dt',
      'dd',
      'strong',
      'b',
      'em',
      'i',
      'u',
      's',
      'ul',
      'ol',
      'li',
      'blockquote',
      'pre',
      'code',
      'a',
      'img',
      'table',
      'thead',
      'tbody',
      'tfoot',
      'caption',
      'tr',
      'th',
      'td',
      'hr',
    ],
    allowedAttributes: {
      a: ['href', 'title'],
      img: ['src', 'alt', 'title'],
      span: ['data-font-size'],
      th: ['colspan', 'rowspan', 'scope'],
      td: ['colspan', 'rowspan'],
      hr: ['data-page-break'],
    },
    transformTags: {
      th: (tagName, attribs) => {
        const cell = tableCell(tagName, attribs);
        if (
          !['row', 'col', 'rowgroup', 'colgroup'].includes(cell.attribs.scope)
        )
          delete cell.attribs.scope;
        return cell;
      },
      td: tableCell,
      span: (tagName, attribs) => {
        const size = attribs['data-font-size'];
        if (
          !/^(?:[89]|[1-6]\d|7[0-2])(?:\.5)?$/.test(size ?? '') ||
          Number(size) > 72
        )
          delete attribs['data-font-size'];
        return { tagName, attribs };
      },
      // A semantic marker for the future editor/viewer, not arbitrary styles.
      hr: (tagName, attribs) => {
        if (attribs['data-page-break'] !== 'true')
          delete attribs['data-page-break'];
        return { tagName, attribs };
      },
    },
    allowedSchemes: ['http', 'https'],
    allowProtocolRelative: false,
    exclusiveFilter: (frame) =>
      (frame.tag === 'img' && !/^https?:\/\//i.test(frame.attribs.src ?? '')) ||
      (frame.tag === 'a' && !/^https?:\/\//i.test(frame.attribs.href ?? '')),
  });
}
