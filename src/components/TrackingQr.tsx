import React, { useMemo } from 'react';
import qrcode from 'qrcode-generator';

interface TrackingQrProps {
  code: string;
}

/**
 * QR code of the tracking code, drawn in the browser only.
 * Nothing is sent anywhere: the picture is built from the code already on this page.
 */
export const TrackingQr: React.FC<TrackingQrProps> = ({ code }) => {
  const { count, path } = useMemo(() => {
    const qr = qrcode(0, 'M');
    qr.addData(code);
    qr.make();
    const n = qr.getModuleCount();
    let d = '';
    for (let r = 0; r < n; r += 1) {
      for (let c = 0; c < n; c += 1) {
        if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
      }
    }
    return { count: n, path: d };
  }, [code]);

  const quiet = 4;
  const size = count + quiet * 2;
  return (
    <div className="flex flex-col items-center gap-2 pt-2" data-testid="tracking-qr">
      <svg
        role="img"
        aria-label="QR code containing your tracking code"
        viewBox={`${-quiet} ${-quiet} ${size} ${size}`}
        width="168"
        height="168"
        shapeRendering="crispEdges"
        className="bg-white rounded-md border border-slate-200"
      >
        <rect x={-quiet} y={-quiet} width={size} height={size} fill="#ffffff" />
        <path d={path} fill="#0f172a" />
      </svg>
      <p className="text-xs text-slate-600 max-w-xs leading-relaxed">
        Scan with your phone camera to save the code. Keep this QR code private: anyone who has it can open your case.
      </p>
    </div>
  );
};
