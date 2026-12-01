// Public synthetic text-layer PDFs; no private documents or parser substitutes.
export function longPdf(pages, {empty = [], special = {}} = {}) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const children = [];
  for (let page = 1; page <= pages; page++) {
    const pageId = objects.length + 1, streamId = pageId + 1;
    children.push(pageId + ' 0 R');
    const lines = special[page] ?? Array.from({length: 36}, (_, line) =>
      `Page ${page} section ${line + 1}: General operational background and ordinary reference material.`);
    const content = empty.includes(page) ? '0.5 g 70 500 120 80 re f' : 'BT /F1 9 Tf 40 750 Td 16 TL\n' + lines.map((text, i) =>
      (i ? 'T* ' : '') + '(' + text.replace(/[()\\]/g, c => '\\' + c) + ') Tj').join('\n') + '\nET';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + streamId + ' 0 R >>',
      `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  }
  objects[1] = '<< /Type /Pages /Kids [' + children.join(' ') + '] /Count ' + pages + ' >>';
  let text = '%PDF-1.4\n'; const offsets = [0];
  for (const [i, object] of objects.entries()) {offsets.push(Buffer.byteLength(text)); text += `${i + 1} 0 obj\n${object}\nendobj\n`;}
  const offset = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.slice(1).map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${offset}\n%%EOF\n`;
  return Buffer.from(text);
}
