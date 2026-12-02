import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import type { Certificate } from '../entities/certificate.entity';

const regularFont =
  '@expo-google-fonts/be-vietnam-pro/400Regular/BeVietnamPro_400Regular.ttf';
const boldFont =
  '@expo-google-fonts/be-vietnam-pro/700Bold/BeVietnamPro_700Bold.ttf';
const ink = '#192A38';
const accent = '#08758A';
const muted = '#68717D';

export async function renderCertificatePdf(
  certificate: Pick<
    Certificate,
    'courseTitle' | 'issuedAt' | 'contentVersion' | 'verificationCode'
  >,
  recipientName: string,
  verificationUrl: string,
): Promise<Buffer> {
  const page = new PDFDocument({
    size: 'A4',
    layout: 'portrait',
    margin: 0,
    info: { Title: 'Chứng chỉ hoàn thành khóa học', Author: 'Lumina LMS' },
  });
  const { width, height } = page.page;
  page.registerFont('regular', require.resolve(regularFont));
  page.registerFont('bold', require.resolve(boldFont));
  page.rect(0, 0, width, height).fill('#FDFCFF');
  page
    .rect(23, 23, width - 46, height - 46)
    .lineWidth(0.7)
    .stroke('#DEE6EE');
  page
    .rect(29, 29, width - 58, height - 58)
    .lineWidth(0.35)
    .stroke('#EDF0F5');
  for (const [x, y, sx, sy] of [
    [35, 35, 1, 1],
    [width - 35, 35, -1, 1],
    [35, height - 35, 1, -1],
    [width - 35, height - 35, -1, -1],
  ]) {
    page
      .moveTo(x, y + sy * 17)
      .lineTo(x, y)
      .lineTo(x + sx * 17, y)
      .lineWidth(1)
      .stroke('#8CB7C1');
    page
      .moveTo(x + sx * 5, y + sy * 12)
      .lineTo(x + sx * 12, y + sy * 5)
      .lineWidth(0.6)
      .stroke('#C7DCE2');
  }

  drawWatermark(page, width / 2, 473);

  // The page follows the portrait Figma composition; only real certificate fields are printed.
  const center = { align: 'center' as const, width: width - 116 };
  const brandX = width / 2 - 91;
  page.roundedRect(brandX, 76, 30, 30, 7).fill(accent);
  page
    .moveTo(brandX + 7, 84)
    .lineTo(brandX + 15, 87)
    .lineTo(brandX + 23, 84)
    .lineTo(brandX + 23, 97)
    .lineTo(brandX + 15, 100)
    .lineTo(brandX + 7, 97)
    .closePath()
    .lineWidth(1)
    .stroke('#FFFFFF');
  page
    .moveTo(brandX + 15, 87)
    .lineTo(brandX + 15, 100)
    .stroke('#FFFFFF');
  page
    .fillColor(accent)
    .font('bold')
    .fontSize(17)
    .text('LUMINA LMS', brandX + 41, 81, { width: 160, lineBreak: false });
  page
    .font('regular')
    .fontSize(8)
    .fillColor(accent)
    .text('CERTIFICATE OF COMPLETION', 58, 139, {
      ...center,
      characterSpacing: 1.5,
    });
  page
    .fillColor(ink)
    .font('bold')
    .fontSize(27)
    .text('CHỨNG CHỈ HOÀN THÀNH', 45, 168, {
      width: width - 90,
      align: 'center',
    });
  page
    .moveTo(width / 2 - 28, 216)
    .lineTo(width / 2 + 28, 216)
    .lineWidth(0.8)
    .stroke('#B4CDD6');
  page
    .font('regular')
    .fontSize(11)
    .fillColor(muted)
    .text('Chứng chỉ được trao cho', 58, 240, center);
  page.fillColor(accent);
  centeredText(
    page,
    recipientName.normalize('NFC').replace(/\s+/g, ' ').trim(),
    270,
    89,
    34,
  );
  page
    .font('regular')
    .fontSize(11)
    .fillColor(muted)
    .text('đã hoàn thành khóa học', 58, 382, center);
  page
    .save()
    .fillOpacity(0.8)
    .roundedRect(58, 412, width - 116, 118, 10)
    .fill('#F0F0FA')
    .restore();
  page.fillColor(ink);
  centeredText(
    page,
    certificate.courseTitle.normalize('NFC').replace(/\s+/g, ' ').trim(),
    428,
    86,
    21,
  );

  const date = new Intl.DateTimeFormat('vi-VN', {
    dateStyle: 'long',
    timeZone: 'Asia/Ho_Chi_Minh',
  }).format(certificate.issuedAt);
  const columnWidth = (width - 132) / 2;
  page
    .font('regular')
    .fontSize(9)
    .fillColor(muted)
    .text('Ngày cấp', 66, 554, { width: columnWidth, align: 'center' })
    .text('Phiên bản khóa học', width / 2, 554, {
      width: columnWidth,
      align: 'center',
    });
  page
    .font('bold')
    .fontSize(12)
    .fillColor(accent)
    .text(date, 66, 576, { width: columnWidth, align: 'center' })
    .text(`v${certificate.contentVersion}`, width / 2, 576, {
      width: columnWidth,
      align: 'center',
    });
  page
    .moveTo(width / 2, 552)
    .lineTo(width / 2, 600)
    .lineWidth(0.5)
    .stroke('#DCE3EB');

  page.roundedRect(58, 629, width - 116, 130, 8).fill('#FFFFFF');
  page.font('bold').fontSize(10).fillColor(accent).text('Mã xác minh', 77, 655);
  page
    .font('regular')
    .fontSize(10)
    .fillColor(ink)
    .text(certificate.verificationCode, 77, 682, {
      width: width - 270,
      link: verificationUrl,
    });
  page
    .fontSize(9)
    .fillColor(muted)
    .text('Kiểm tra tính hợp lệ bằng mã hoặc quét QR.', 77, 721, {
      width: width - 270,
    });
  const qrX = width - 176;
  drawQr(page, verificationUrl, qrX, 640, 94);
  page
    .font('regular')
    .fontSize(8)
    .fillColor(accent)
    .text('Quét để xác minh', qrX - 5, 738, { width: 104, align: 'center' });

  return new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    page.on('data', (part: Buffer) => parts.push(part));
    page.once('error', reject);
    page.once('end', () => resolve(Buffer.concat(parts)));
    page.end();
  });
}

function drawWatermark(page: PDFKit.PDFDocument, x: number, y: number) {
  page.save().opacity(0.28).strokeColor('#C8D3E4');
  page.circle(x, y, 134).lineWidth(5).stroke();
  page.circle(x, y, 120).lineWidth(1.2).stroke();
  // A quiet book mark, not an issuer seal, signature or additional certificate claim.
  page
    .moveTo(x - 48, y - 32)
    .lineTo(x, y - 15)
    .lineTo(x + 48, y - 32)
    .lineTo(x + 48, y + 35)
    .lineTo(x, y + 51)
    .lineTo(x - 48, y + 35)
    .closePath()
    .lineWidth(5)
    .stroke();
  page
    .moveTo(x, y - 15)
    .lineTo(x, y + 51)
    .stroke();
  page.restore();
}

function centeredText(
  page: PDFKit.PDFDocument,
  value: string,
  y: number,
  height: number,
  size: number,
) {
  const options = { width: page.page.width - 148, align: 'center' as const };
  page.font('bold').fontSize(size);
  let measured = page.heightOfString(value, options);
  while (measured > height && size > 10) {
    page.fontSize(--size);
    measured = page.heightOfString(value, options);
  }
  page.text(value, 74, y + Math.max(0, (height - measured) / 2), options);
}

function drawQr(
  page: PDFKit.PDFDocument,
  url: string,
  x: number,
  y: number,
  size: number,
) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const quietZone = 4;
  const dimension = size / (modules.size + quietZone * 2);
  page.rect(x, y, size, size).fill('#FFFFFF');
  for (let row = 0; row < modules.size; row += 1) {
    for (let column = 0; column < modules.size; column += 1) {
      if (modules.get(row, column))
        page.rect(
          x + (column + quietZone) * dimension,
          y + (row + quietZone) * dimension,
          dimension,
          dimension,
        );
    }
  }
  page.fill('#000000').link(x, y, size, size, url);
}
