/**
 * 测试用的最小 PDF：每页一行文字，默认 Helvetica，可选未嵌入的标准中文字体。现场拼出来，不放二进制样本。
 */
export function minimalPdf(pages: readonly string[], options: { cjk?: boolean } = {}): Uint8Array {
  const objects: string[] = []
  const pageIds = pages.map((_, index) => 4 + index * 2)
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>'
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${String(id)} 0 R`).join(' ')}] /Count ${String(pages.length)} >>`
  objects[3] = options.cjk
    ? '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 0 >> /FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 900 /Descent -200 /CapHeight 900 /StemV 80 >> /DW 1000 >>] >>'
    : '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  pages.forEach((text, index) => {
    // 标准 CJK 字体只声明字体名而不嵌入字形，重现依赖宿主字体回退的 PDF。
    const shown = options.cjk ? `<${Array.from(text, char => char.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>` : `(${text})`
    const stream = `BT /F1 24 Tf 72 720 Td ${shown} Tj ET`
    objects[4 + index * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(5 + index * 2)} 0 R >>`
    objects[5 + index * 2] = `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`
  })
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  for (let id = 1; id < objects.length; id += 1) {
    offsets.push(body.length)
    body += `${String(id)} 0 obj\n${objects[id] ?? ''}\nendobj\n`
  }
  const xref = body.length
  body += `xref\n0 ${String(objects.length)}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  body += `trailer\n<< /Size ${String(objects.length)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

/** PNG 文件头。 */
export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47]
