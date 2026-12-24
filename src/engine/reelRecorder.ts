import { formatDistance, formatLocalDate, formatLocalTime, travelModeColor, travelModeLabel } from '../utils/geo';
import type { TravelMode } from '../types/travel';

export interface ReelOverlayFrame {
  yearLabel: string;
  dateIso: string;
  tzOffsetMinutes: number;
  originName: string;
  destName: string;
  destRegion: string;
  travelMode: TravelMode;
  legDistanceMeters: number;
  legEstimated: boolean;
  totalDistanceMeters: number;
  progress: number; // 0..1
  sceneIndex: number;
  totalScenes: number;
  hasRealTrace?: boolean;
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
 * Browser-side canvas compositor that records the live MapLibre map +
 * crisp cinematic Reel overlays directly to a downloadable MP4 / WebM file.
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

    // 1. Draw live MapLibre frame using object-fit: cover math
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

    // 2. Subtle top & bottom editorial gradients for razor-sharp typography
    const topGrad = ctx.createLinearGradient(0, 0, 0, H * 0.24);
    topGrad.addColorStop(0, 'rgba(5, 7, 11, 0.78)');
    topGrad.addColorStop(1, 'rgba(5, 7, 11, 0)');
    ctx.fillStyle = topGrad;
    ctx.fillRect(0, 0, W, H * 0.24);

    const botGrad = ctx.createLinearGradient(0, H * 0.62, 0, H);
    botGrad.addColorStop(0, 'rgba(5, 7, 11, 0)');
    botGrad.addColorStop(1, 'rgba(5, 7, 11, 0.88)');
    ctx.fillStyle = botGrad;
    ctx.fillRect(0, H * 0.62, W, H * 0.38);

    const pad = Math.round(64 * scale);

    // 3. Top Header (Brand + Year)
    ctx.save();
    ctx.fillStyle = '#f59e0b';
    ctx.beginPath();
    ctx.arc(pad + 6 * scale, pad + 14 * scale, 6 * scale, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#f5f5f0';
    ctx.font = `700 ${Math.round(28 * scale)}px "Space Grotesk", Inter, sans-serif`;
    ctx.fillText('WAYPOINT', pad + 24 * scale, pad + 23 * scale);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(245, 245, 240, 0.8)';
    ctx.font = `600 ${Math.round(24 * scale)}px "JetBrains Mono", monospace`;
    ctx.fillText(overlay.yearLabel.toUpperCase(), W - pad, pad + 23 * scale);
    ctx.restore();

    if (overlay.isFinale) {
      // Finale Recap Card
      const cardW = isVertical ? W - pad * 2 : Math.round(760 * scale);
      const cardH = Math.round((overlay.topCities?.length ? 360 : 280) * scale);
      const cx = (W - cardW) / 2;
      const cy = H - cardH - Math.round(120 * scale);

      ctx.save();
      roundRectPath(ctx, cx, cy, cardW, cardH, 36 * scale);
      ctx.fillStyle = 'rgba(9, 11, 16, 0.86)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.16)';
      ctx.lineWidth = 2 * scale;
      ctx.stroke();

      ctx.fillStyle = '#f59e0b';
      ctx.font = `600 ${Math.round(20 * scale)}px "JetBrains Mono", monospace`;
      ctx.fillText(`${overlay.yearLabel.toUpperCase()} RECAP`, cx + 44 * scale, cy + 62 * scale);

      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.round(88 * scale)}px "Space Grotesk", Inter, sans-serif`;
      ctx.fillText(formatDistance(overlay.totalDistanceMeters, true), cx + 44 * scale, cy + 162 * scale);

      ctx.fillStyle = 'rgba(228, 228, 231, 0.88)';
      ctx.font = `500 ${Math.round(26 * scale)}px Inter, sans-serif`;
      const meta = `${overlay.totalScenes} legs${overlay.topMonth ? `  ·  Peak: ${overlay.topMonth}` : ''}`;
      ctx.fillText(meta, cx + 44 * scale, cy + 216 * scale);

      if (overlay.topCities && overlay.topCities.length > 0) {
        ctx.fillStyle = 'rgba(245, 245, 240, 0.72)';
        ctx.font = `500 ${Math.round(23 * scale)}px Inter, sans-serif`;
        ctx.fillText(overlay.topCities.slice(0, 4).join('  ·  '), cx + 44 * scale, cy + 286 * scale);
      }
      ctx.restore();
    } else {
      // Active Journey Editorial Card
      const cardBottom = H - Math.round(115 * scale);
      const cardH = Math.round(270 * scale);
      const cardW = isVertical ? W - pad * 2 : Math.round(720 * scale);
      const cx = pad;
      const cy = cardBottom - cardH;

      ctx.save();
      roundRectPath(ctx, cx, cy, cardW, cardH, 30 * scale);
      ctx.fillStyle = 'rgba(8, 10, 14, 0.82)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.14)';
      ctx.lineWidth = 1.5 * scale;
      ctx.stroke();

      const innerX = cx + 38 * scale;
      const dateStr = formatLocalDate(overlay.dateIso, overlay.tzOffsetMinutes, {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      }).toUpperCase();
      const timeStr = formatLocalTime(overlay.dateIso, overlay.tzOffsetMinutes);

      ctx.fillStyle = '#fcd34d';
      ctx.font = `600 ${Math.round(22 * scale)}px "JetBrains Mono", monospace`;
      ctx.fillText(`${dateStr}  ${timeStr}`, innerX, cy + 56 * scale);

      // Mode pill
      const modeText = travelModeLabel(overlay.travelMode).toUpperCase();
      ctx.font = `700 ${Math.round(18 * scale)}px Inter, sans-serif`;
      const pillW = ctx.measureText(modeText).width + 32 * scale;
      const pillX = cx + cardW - 38 * scale - pillW;
      const pillY = cy + 32 * scale;
      roundRectPath(ctx, pillX, pillY, pillW, 34 * scale, 17 * scale);
      ctx.fillStyle = travelModeColor(overlay.travelMode);
      ctx.fill();
      ctx.fillStyle = '#09090b';
      ctx.textAlign = 'center';
      ctx.fillText(modeText, pillX + pillW / 2, pillY + 23 * scale);
      ctx.textAlign = 'left';

      // Destination city
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${Math.round(58 * scale)}px "Space Grotesk", Inter, sans-serif`;
      ctx.fillText(overlay.destName.slice(0, 22), innerX, cy + 132 * scale);

      if (overlay.destRegion) {
        ctx.fillStyle = 'rgba(228, 228, 231, 0.85)';
        ctx.font = `500 ${Math.round(26 * scale)}px Inter, sans-serif`;
        ctx.fillText(overlay.destRegion.slice(0, 36), innerX, cy + 172 * scale);
      }

      // Divider
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(innerX, cy + 196 * scale);
      ctx.lineTo(cx + cardW - 38 * scale, cy + 196 * scale);
      ctx.stroke();

      // Origin + leg distance + odometer
      ctx.fillStyle = 'rgba(212, 212, 216, 0.9)';
      ctx.font = `500 ${Math.round(23 * scale)}px Inter, sans-serif`;
      ctx.fillText(`from ${overlay.originName.slice(0, 22)}`, innerX, cy + 234 * scale);

      ctx.textAlign = 'right';
      ctx.fillStyle = '#fcd34d';
      ctx.font = `600 ${Math.round(24 * scale)}px "JetBrains Mono", monospace`;
      ctx.fillText(
        `${formatDistance(overlay.totalDistanceMeters, true)} total`,
        cx + cardW - 38 * scale,
        cy + 234 * scale
      );
      ctx.restore();
    }

    // 4. Crisp bottom progress bar
    const barY = H - Math.round(62 * scale);
    const barW = W - pad * 2;
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    roundRectPath(ctx, pad, barY, barW, 6 * scale, 3 * scale);
    ctx.fill();

    const fillW = Math.max(6 * scale, barW * Math.min(1, Math.max(0, overlay.progress)));
    ctx.fillStyle = '#f59e0b';
    roundRectPath(ctx, pad, barY, fillW, 6 * scale, 3 * scale);
    ctx.fill();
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
