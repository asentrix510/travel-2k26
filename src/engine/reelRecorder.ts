import { formatDistance } from '../utils/geo';

export interface ReelOverlayFrame {
  yearLabel: string;
  dateIso: string;
  tzOffsetMinutes: number;
  originName: string;
  destName: string;
  destRegion: string;
  legDistanceMeters: number;
  legEstimated: boolean;
  totalDistanceMeters: number;
  progress: number; // 0..1
  sceneIndex: number;
  totalScenes: number;
  isFinale?: boolean;
  topCities?: string[];
  topMonth?: string;
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function pickSupportedMime(): { mimeType: string; ext: string } {
  const candidates = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c.mimeType)) {
      return c;
    }
  }
  return { mimeType: '', ext: 'webm' };
}

/**
 * Clean, distraction-free Reel canvas compositor.
 * Shows ONLY the live map + unbroken route traces + crisp place name (no menus or mode badges).
 */
export class ReelRecorder {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private recorder: MediaRecorder | null = null;
  private chunks: BlobPart[] = [];
  private ext = 'webm';
  private active = false;

  constructor(width = 1080, height = 1920) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Unable to initialize canvas 2D context for video export.');
    this.ctx = ctx;
  }

  get isRecording(): boolean {
    return this.active;
  }

  start(fps = 30): void {
    this.chunks = [];
    const { mimeType, ext } = pickSupportedMime();
    this.ext = ext;
    const stream = this.canvas.captureStream(fps);
    this.recorder = new MediaRecorder(
      stream,
      mimeType
        ? { mimeType, videoBitsPerSecond: 8_000_000 }
        : { videoBitsPerSecond: 8_000_000 }
    );
    this.recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.chunks.push(e.data);
    };
    this.recorder.start(250);
    this.active = true;
  }

  drawFrame(mapCanvas: HTMLCanvasElement, overlay: ReelOverlayFrame): void {
    if (!this.active) return;
    const { ctx, canvas } = this;
    const W = canvas.width;
    const H = canvas.height;
    const isVertical = H > W;
    const scale = isVertical ? W / 1080 : H / 1080;

    // 1. Full-bleed live map frame (object-fit: cover)
    ctx.fillStyle = '#06070a';
    ctx.fillRect(0, 0, W, H);
    const mw = mapCanvas.width;
    const mh = mapCanvas.height;
    if (mw > 0 && mh > 0) {
      const mapRatio = mw / mh;
      const outRatio = W / H;
      let sx = 0;
      let sy = 0;
      let sw = mw;
      let sh = mh;
      if (mapRatio > outRatio) {
        sw = mh * outRatio;
        sx = (mw - sw) / 2;
      } else {
        sh = mw / outRatio;
        sy = (mh - sh) / 2;
      }
      ctx.drawImage(mapCanvas, sx, sy, sw, sh, 0, 0, W, H);
    }

    // Subtle bottom fade only so the place name reads crisply
    const botGrad = ctx.createLinearGradient(0, H * 0.72, 0, H);
    botGrad.addColorStop(0, 'rgba(6, 7, 10, 0)');
    botGrad.addColorStop(1, 'rgba(6, 7, 10, 0.72)');
    ctx.fillStyle = botGrad;
    ctx.fillRect(0, H * 0.72, W, H * 0.28);

    const pad = Math.round(64 * scale);

    if (overlay.isFinale) {
      // Minimal finale card
      const cardW = isVertical ? W - pad * 2 : Math.round(620 * scale);
      const cardH = Math.round((overlay.topCities?.length ? 260 : 190) * scale);
      const cx = (W - cardW) / 2;
      const cy = H - cardH - Math.round(140 * scale);

      ctx.save();
      roundRectPath(ctx, cx, cy, cardW, cardH, 32 * scale);
      ctx.fillStyle = 'rgba(10, 12, 16, 0.76)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 1.5 * scale;
      ctx.stroke();

      ctx.textAlign = 'center';
      ctx.fillStyle = '#F59E0B';
      ctx.font = `600 ${Math.round(20 * scale)}px "JetBrains Mono", monospace`;
      ctx.fillText(overlay.yearLabel.toUpperCase(), W / 2, cy + 52 * scale);

      ctx.fillStyle = '#F5F5F0';
      ctx.font = `700 ${Math.round(76 * scale)}px "Space Grotesk", Inter, sans-serif`;
      ctx.fillText(formatDistance(overlay.totalDistanceMeters, true), W / 2, cy + 138 * scale);

      if (overlay.topCities && overlay.topCities.length > 0) {
        ctx.fillStyle = 'rgba(245, 245, 240, 0.78)';
        ctx.font = `500 ${Math.round(24 * scale)}px Inter, sans-serif`;
        ctx.fillText(overlay.topCities.slice(0, 4).join('  ·  '), W / 2, cy + 206 * scale);
      }
      ctx.restore();
      return;
    }

    // Active Reel frame: ONLY clean minimal place name pill!
    ctx.save();
    ctx.font = `700 ${Math.round(48 * scale)}px "Space Grotesk", Inter, sans-serif`;
    const title = overlay.destName.slice(0, 26);
    const titleW = ctx.measureText(title).width;

    const hasRegion = Boolean(overlay.destRegion);
    ctx.font = `500 ${Math.round(24 * scale)}px Inter, sans-serif`;
    const region = hasRegion ? overlay.destRegion.slice(0, 34) : '';
    const regionW = hasRegion ? ctx.measureText(region).width : 0;

    const innerW = Math.max(titleW, regionW);
    const pillPadX = Math.round(40 * scale);
    const pillW = Math.min(W - pad * 2, innerW + pillPadX * 2);
    const pillH = Math.round((hasRegion ? 128 : 92) * scale);
    const px = isVertical ? (W - pillW) / 2 : pad;
    const py = H - pillH - Math.round((isVertical ? 140 : 72) * scale);

    roundRectPath(ctx, px, py, pillW, pillH, 28 * scale);
    ctx.fillStyle = 'rgba(10, 12, 16, 0.72)';
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = 1.5 * scale;
    ctx.stroke();

    ctx.textAlign = isVertical ? 'center' : 'left';
    const textX = isVertical ? W / 2 : px + pillPadX;

    ctx.fillStyle = '#F5F5F0';
    ctx.font = `700 ${Math.round(48 * scale)}px "Space Grotesk", Inter, sans-serif`;
    ctx.fillText(title, textX, py + Math.round(62 * scale));

    if (hasRegion) {
      ctx.fillStyle = 'rgba(245, 245, 240, 0.72)';
      ctx.font = `500 ${Math.round(24 * scale)}px Inter, sans-serif`;
      ctx.fillText(region, textX, py + Math.round(100 * scale));
    }
    ctx.restore();
  }

  async stopAndDownload(filenameBase: string): Promise<void> {
    if (!this.recorder || !this.active) return;
    this.active = false;
    const rec = this.recorder;
    this.recorder = null;

    await new Promise<void>((resolve) => {
      rec.onstop = () => resolve();
      rec.stop();
    });

    const blob = new Blob(this.chunks, {
      type: rec.mimeType || (this.ext === 'mp4' ? 'video/mp4' : 'video/webm'),
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filenameBase}.${this.ext}`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    this.chunks = [];
  }
}
