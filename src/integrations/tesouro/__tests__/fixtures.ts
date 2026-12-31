export const CSV_HEADER =
  "Tipo Titulo;Data Vencimento;Data Base;Taxa Compra Manha;Taxa Venda Manha;PU Compra Manha;PU Venda Manha;PU Base Manha";

/** A quote row; `base` is DD/MM/YYYY and `pu` a Brazilian number. */
export const row = (
  name: string,
  base: string,
  pu = "1.000,50",
  maturity = "01/03/2029",
) => `${name};${maturity};${base};0,10;0,11;${pu};999,00;999,00`;

export const csv = (...rows: string[]) =>
  [CSV_HEADER, ...rows, ""].join("\r\n");

/** Splits the bytes into small chunks, to cross line and character borders. */
export function stream(
  text: string,
  encoding: "utf8" | "latin1" = "utf8",
): ReadableStream<Uint8Array> {
  const bytes = new Uint8Array(Buffer.from(text, encoding));
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 7) {
        controller.enqueue(bytes.slice(i, i + 7));
      }
      controller.close();
    },
  });
}
