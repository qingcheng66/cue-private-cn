// Extracts plain text from a resume/job-description file (PDF or DOCX) so it can be
// dropped into the existing Settings textareas. No OCR — text layer only.
const fs = require('fs');
const path = require('path');

const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024; // 20 MB cap to prevent OOM on malformed/huge files

async function parseDocumentFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const stat = fs.statSync(filePath);
  if (stat.size > MAX_DOCUMENT_BYTES) {
    throw new Error(`文件过大（${Math.round(stat.size / (1024 * 1024))} MB），请导入 20 MB 以内的 PDF 或 DOCX 文档。`);
  }
  const buf = fs.readFileSync(filePath);
  if (ext === '.pdf') {
    const pdfParse = require('pdf-parse');
    const res = await pdfParse(buf);
    return (res.text || '').trim();
  }
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const res = await mammoth.extractRawText({ buffer: buf });
    return (res.value || '').trim();
  }
  throw new Error('Unsupported file type: ' + (ext || '(none)') + '. Use a PDF or DOCX file.');
}

module.exports = { parseDocumentFile };
