import { sanitizeRichText } from './rich-text';

describe('rich text sanitization', () => {
  it('preserves imported structure and semantic page breaks across repeated saves', () => {
    const body =
      '<h1>Terms</h1><dl><dt>API</dt><dd>Definition</dd></dl><table><caption>Glossary</caption><thead><tr><th colspan="2" scope="col">Term</th></tr></thead><tbody><tr><td rowspan="2"><span data-font-size="12.5">Text</span></td><td>Meaning</td></tr></tbody></table><hr data-page-break="true">';
    const clean = sanitizeRichText(body);
    expect(clean).toContain('<h1>Terms</h1>');
    expect(clean).toContain('<dl><dt>API</dt><dd>Definition</dd></dl>');
    expect(clean).toContain('<th colspan="2" scope="col">');
    expect(clean).toContain('<td rowspan="2">');
    expect(clean).toContain('<span data-font-size="12.5">');
    expect(clean).toContain('data-page-break="true"');
    expect(sanitizeRichText(clean)).toBe(clean);
  });
  it('drops invalid layout attributes without dropping cell text', () => {
    const clean = sanitizeRichText(
      '<table><tr><th colspan="999999" rowspan="0" scope="evil" onclick="evil()">Header</th><td colspan="-1" rowspan="2.5">Cell</td></tr></table><span data-font-size="72.5" style="font-size:999px" onmouseover="evil()">Text</span><hr data-page-break="evil">',
    );
    expect(clean).toContain('<th>Header</th>');
    expect(clean).toContain('<td>Cell</td>');
    expect(clean).toContain('<span>Text</span>');
    expect(clean).not.toMatch(
      /colspan|rowspan|scope|style|onclick|onmouseover|data-page-break/,
    );
  });
  it('keeps text, tables and an inline HTTPS image', () => {
    const body =
      '<p>Before</p><img src="https://example.com/image.png" alt="Image" /><p>After</p><table><tr><td>Cell</td></tr></table>';
    const clean = sanitizeRichText(body);
    expect(clean).toContain('<p>Before</p>');
    expect(clean).toContain('src="https://example.com/image.png"');
    expect(clean).toContain('<p>After</p>');
    expect(clean).toContain('<td>Cell</td>');
  });
  it('removes scripts, handlers, embeds, styles and unsafe URLs', () => {
    const clean = sanitizeRichText(
      '<script>alert(1)</script><p onclick="evil()" style="color:red">Safe</p><img src="javascript:evil()"><img src="//evil.test/a"><img src="data:image/svg+xml,bad"><iframe src="https://example.com"></iframe><a href="javascript:evil()">Bad</a>',
    );
    expect(clean).toBe('<p>Safe</p>');
  });
});
