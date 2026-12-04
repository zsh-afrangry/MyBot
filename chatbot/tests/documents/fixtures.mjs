// Public synthetic text-layer PDFs; no private documents or parser substitutes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const run = promisify(execFile);

export function longPdf(pages, {empty = [], special = {}, columns = {}} = {}) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const children = [];
  for (let page = 1; page <= pages; page++) {
    const pageId = objects.length + 1, streamId = pageId + 1;
    children.push(pageId + ' 0 R');
    const lines = special[page] ?? Array.from({length: 36}, (_, line) =>
      `Page ${page} section ${line + 1}: General operational background and ordinary reference material.`);
    const block = (lines,x,leading=16) => 'BT /F1 9 Tf '+x+' 750 Td '+leading+' TL\n' + lines.map((text, i) =>
      (i ? 'T* ' : '') + '(' + text.replace(/[()\\]/g, c => '\\' + c) + ') Tj').join('\n') + '\nET';
    const content = empty.includes(page) ? '0.5 g 70 500 120 80 re f' : columns[page]
      ? columns[page].map((column,index)=>block(column,40+index*280,10)).join('\n') : block(lines,40);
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

// Binary-safe PDF serialization for the JPEG fixtures; longPdf stays unchanged.
function imageFixturePdf(objects) {
  const chunks = [Buffer.from('%PDF-1.4\n')], offsets = [0];
  let size = chunks[0].length;
  for (const [index, object] of objects.entries()) {
    offsets.push(size);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), Buffer.from(object), Buffer.from('\nendobj\n')]);
    chunks.push(chunk); size += chunk.length;
  }
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` + offsets.slice(1)
    .map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('') +
    `trailer\n<< /Root 1 0 R /Size ${objects.length + 1} >>\nstartxref\n${size}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

// Each page contains only an embedded JPEG: Poppler finds no hidden text layer,
// while the large, clean Helvetica letters remain legible to real Tesseract.
export async function scannedPdf(linesByPage) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kurumi-scanned-pdf-'));
  try {
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>', ''], children = [];
    for (const lines of linesByPage) {
      const content = 'BT /F1 24 Tf 40 720 Td 36 TL\n' + lines.map((line, index) =>
        (index ? 'T* ' : '') + '(' + line.replace(/[()\\]/g, c => '\\' + c) + ') Tj').join('\n') + '\nET';
      const source = imageFixturePdf(['<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [4 0 R] /Count 1 >>', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
        `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`]);
      const file = path.join(work, 'source.pdf'), prefix = path.join(work, 'page');
      fs.writeFileSync(file, source);
      await run('/usr/bin/pdftoppm', ['-jpeg', '-r', '150', '-singlefile', file, prefix], {timeout: 30000});
      const image = fs.readFileSync(prefix + '.jpg');
      const pageId = objects.length + 1, streamId = pageId + 1, imageId = pageId + 2;
      children.push(pageId + ' 0 R');
      const drawing = 'q 612 0 0 792 0 0 cm /Im0 Do Q';
      objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${streamId} 0 R >>`,
        `<< /Length ${Buffer.byteLength(drawing)} >>\nstream\n${drawing}\nendstream`,
        Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width 1275 /Height 1650 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${image.length} >>\nstream\n`),
          image, Buffer.from('\nendstream')]));
    }
    objects[1] = '<< /Type /Pages /Kids [' + children.join(' ') + '] /Count ' + linesByPage.length + ' >>';
    return imageFixturePdf(objects);
  } finally {fs.rmSync(work, {recursive: true, force: true});}
}
