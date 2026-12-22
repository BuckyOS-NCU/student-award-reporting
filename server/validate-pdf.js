// Parse untrusted files away from the HTTP event loop. Never render or rewrite the student's PDF.
import { parentPort, workerData } from 'node:worker_threads';
import pdf from 'pdf-lib/dist/pdf-lib.min.js';

try {
  const document = await pdf.PDFDocument.load(workerData, {
    updateMetadata: false, throwOnInvalidObject: true, ignoreEncryption: true
  });
  parentPort.postMessage(document.getPageCount() > 0);
} catch {
  parentPort.postMessage(false);
}
