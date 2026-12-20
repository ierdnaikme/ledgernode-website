import { useEffect, useRef } from "preact/hooks";
import { encode } from "uqr";

interface Props {
  /** The exact text to encode. It may hold a secret, so it is drawn here and never sent anywhere. */
  readonly text: string;
  /** The accessible name of the image. */
  readonly label: string;
  readonly id?: string;
}

/** Pixels per module on the canvas; CSS scales the canvas down to fit. */
const scale = 8;
/** The quiet zone the QR specification asks for, in modules. */
const border = 4;

/**
 * Draws a QR code on a canvas, dark on light whatever the colour scheme, so phone cameras read it.
 * The size comes from canvas attributes and the stylesheet; no inline style (the CSP forbids it).
 */
export function QrCode({ text, label, id }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const qr = encode(text, { ecc: "M", border });

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (element === null || context === null || context === undefined) {
      return;
    }
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, element.width, element.height);
    context.fillStyle = "#000000";
    qr.data.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) {
          context.fillRect(x * scale, y * scale, scale, scale);
        }
      });
    });
  }, [text]);

  return (
    <canvas
      ref={canvas}
      class="qr"
      width={qr.size * scale}
      height={qr.size * scale}
      role="img"
      aria-label={label}
      {...(id === undefined ? {} : { id })}
    />
  );
}
