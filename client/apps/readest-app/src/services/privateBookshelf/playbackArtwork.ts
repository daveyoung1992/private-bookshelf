// The OS cannot fetch private cover endpoints. Render one small, self-contained image per
// listening session. Neither the API URL nor the login credentials enter MediaMetadata.
const size = 512;

function titlePage(ctx: CanvasRenderingContext2D, title: string, author: string) {
  const sky = ctx.createLinearGradient(0, 0, 0, size);
  sky.addColorStop(0, '#112e35');
  sky.addColorStop(1, '#48746b');
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#e7c990';
  ctx.beginPath();
  ctx.arc(256, 101, 26, 0, Math.PI * 2);
  ctx.fill();
  for (const [i, ink] of ['#38605e', '#254d4d', '#153a40'].entries()) {
    const height = 347 + i * 46;
    ctx.beginPath();
    ctx.moveTo(0, height);
    ctx.bezierCurveTo(125, height - 87 + i * 42, 242, height + 155, size, height - 25 - i * 10);
    ctx.lineTo(size, size);
    ctx.lineTo(0, size);
    ctx.fillStyle = ink;
    ctx.fill();
  }
  ctx.strokeStyle = '#dbc69a';
  ctx.lineWidth = 2;
  ctx.strokeRect(24, 24, 464, 464);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#fff4d8';
  const chars = Array.from(title.trim());
  const count = chars.length <= 6 ? 1 : chars.length <= 16 ? 2 : 3;
  const width = Math.ceil(Math.min(chars.length, 30) / count);
  const step = count === 1 ? 78 : count === 2 ? 58 : 47;
  ctx.font = `600 ${step - 5}px "Songti SC", "Noto Serif CJK SC", serif`;
  for (let i = 0; i < count; i++) {
    const line = chars.slice(i * width, (i + 1) * width).join('');
    ctx.fillText(line + (i === count - 1 && chars.length > 30 ? '…' : ''), 256, 226 + (i - (count - 1) / 2) * step, 396);
  }
  ctx.fillStyle = '#f1d8a5';
  ctx.font = '500 31px "Songti SC", "Noto Serif CJK SC", serif';
  ctx.fillText(author.trim(), 256, 355, 374);
}

export async function playbackArtwork(title: string, author: string, cover: Blob | null): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  if (cover) {
    const url = URL.createObjectURL(cover);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      const scale = Math.min(size / image.naturalWidth, size / image.naturalHeight);
      const w = Math.round(scale * image.naturalWidth);
      const h = Math.round(scale * image.naturalHeight);
      ctx.fillStyle = '#10272e';
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(image, (size - w) / 2, (size - h) / 2, w, h);
      return canvas.toDataURL('image/jpeg', 0.89);
    } catch {
      // An undecodable image must not prevent the book and current text from appearing.
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  titlePage(ctx, title, author);
  return canvas.toDataURL('image/jpeg', 0.89);
}
