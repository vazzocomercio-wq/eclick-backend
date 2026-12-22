import { PDFDocument, StandardFonts, degrees, rgb, type PDFFont, type PDFPage } from 'pdf-lib'

/**
 * ETIQUETA ÚNICA do Mercado Livre: etiqueta de envio + DANFE simplificado no
 * rodapé, numa folha só de 100 x 150 mm.
 *
 * O PDF da API do ML (`/shipment_labels?response_type=pdf`) vem com 2 páginas
 * por envio: a etiqueta e o DANFE simplificado. Na térmica isso gasta 2
 * etiquetas e uma delas vai solta na caixa. Aqui a etiqueta do ML é reduzida
 * (VETORIAL — sem virar imagem, continua nítida) e o rodapé recebe o DANFE:
 * código de barras CODE-128C da chave com a barra fina = 2 pontos da térmica
 * (203 dpi → 0,25 mm, alinhado à grade de pontos: a barra não serrilha), chave
 * em grupos de 4, protocolo, nº/série, emissão, tipo, emitente e destinatário —
 * os mesmos campos do DANFE que o próprio ML gera.
 *
 * Validado na Vazzo em 27/11/2026: impresso na térmica, a chave lê no leitor.
 */

export interface DanfeSimplificado {
  chave: string            // 44 dígitos
  numero: string
  serie: string
  emissao: string          // dd/mm/aaaa
  tipo: string             // "1 - Saída"
  protocolo: string        // "129260911067200 30/11/2026 08:16:33"
  emitenteNome: string
  emitenteCnpj: string
  emitenteIe: string
  emitenteUf: string
  destinatarioNome: string
  destinatarioUf: string
}

/** Dados NOSSOS acrescentados à etiqueta (fora da área da etiqueta do ML). */
export interface ExtrasEtiqueta {
  /** nº(s) do pedido na plataforma — carrinho pode juntar vários no mesmo envio */
  pedidos?: string[]
  /** nº da venda/pacote (pack_id): é o "Venda #" que o painel do ML mostra */
  pacote?: string | null
  /** código de quem fez a operação — vertical, na margem lateral */
  operador?: string | null
}

const MM = 72 / 25.4
const W = 100 * MM
const H = 150 * MM
const DOT = 72 / 203            // 1 ponto da térmica em pt
const MODULO = 2 * DOT          // barra fina = 2 pontos (0,250 mm)
const ALT_BARRA = 9 * MM
const RODAPE = 29 * MM          // altura do bloco DANFE

// ── CODE-128 ─────────────────────────────────────────────────────────────
const C128 = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
]
const START_C = 105
const STOP = 106

/** Larguras alternadas (barra, espaço, …) em módulos — CODE-128 subset C. */
export function code128c(digitos: string): number[] {
  if (!/^\d+$/.test(digitos) || digitos.length % 2) throw new Error('CODE-128C exige nº par de dígitos')
  const vals = [START_C]
  for (let i = 0; i < digitos.length; i += 2) vals.push(Number(digitos.slice(i, i + 2)))
  const chk = vals.reduce((s, v, i) => s + v * (i === 0 ? 1 : i), 0) % 103
  const out: number[] = []
  for (const v of [...vals, chk, STOP]) for (const c of C128[v]) out.push(Number(c))
  return out
}

/** Dígito verificador da chave de acesso NF-e (módulo 11). */
export function chaveNfeValida(chave: string): boolean {
  if (!/^\d{44}$/.test(chave)) return false
  let soma = 0
  for (let i = 0; i < 43; i++) soma += Number(chave[42 - i]) * (2 + (i % 8))
  const dv = 11 - (soma % 11)
  return (dv >= 10 ? 0 : dv) === Number(chave[43])
}

// Helvetica padrão do PDF só tem WinAnsi: tira o que não couber (emoji etc.)
function winAnsi(s: string): string {
  return String(s ?? '').normalize('NFC').replace(/[^\x20-\x7E\xA0-\xFF]/g, (ch) => {
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '')
    return /^[\x20-\x7E]+$/.test(base) ? base : ''
  })
}

/** Linha do pedido: "Pedido Mercado Livre: 2000…  ·  Venda 2000…". Vazio = sem linha. */
export function linhaPedido(e: ExtrasEtiqueta): string {
  const ids = [...new Set((e.pedidos ?? []).map((p) => String(p ?? '').trim()).filter(Boolean))]
  if (!ids.length) return ''
  const lista = ids.slice(0, 3).join(', ') + (ids.length > 3 ? ` +${ids.length - 3}` : '')
  const venda = e.pacote && !ids.includes(String(e.pacote)) ? `  ·  Venda ${e.pacote}` : ''
  return `${ids.length > 1 ? 'Pedidos' : 'Pedido'} Mercado Livre: ${lista}${venda}`
}

/** Junta a 1ª página do PDF do ML (etiqueta) com o DANFE no rodapé. */
export async function etiquetaComDanfe(pdfMl: Buffer | Uint8Array, d: DanfeSimplificado, extras: ExtrasEtiqueta = {}): Promise<Buffer> {
  if (!chaveNfeValida(d.chave)) throw new Error(`chave NF-e inválida: ${d.chave}`)
  const out = await PDFDocument.create()
  const [etiqueta] = await out.embedPdf(pdfMl, [0])
  const page = out.addPage([W, H])
  const helv = await out.embedFont(StandardFonts.Helvetica)
  const bold = await out.embedFont(StandardFonts.HelveticaBold)
  const mono = await out.embedFont(StandardFonts.Courier)

  // 1) etiqueta ML reduzida, centrada, no topo (pdf-lib: origem embaixo)
  const alt = H - RODAPE
  const s = alt / etiqueta.height
  const lw = etiqueta.width * s
  page.drawPage(etiqueta, { x: (W - lw) / 2, y: H - alt, width: lw, height: alt })

  // 2) rodapé DANFE simplificado — `topo` = distância desde o topo da folha
  let topo = alt + 0.6 * MM
  page.drawLine({ start: { x: 2 * MM, y: H - topo }, end: { x: W - 2 * MM, y: H - topo }, thickness: 0.6 })
  topo += 0.6 * MM

  const linha = (txt: string, size: number, font: PDFFont, centro = false) => {
    const t = winAnsi(txt)
    let sz = size
    let larg = font.widthOfTextAtSize(t, sz)
    while (larg > W - 6 * MM && sz > 4.2) { sz -= 0.2; larg = font.widthOfTextAtSize(t, sz) }
    const x = centro ? (W - larg) / 2 : 3 * MM
    page.drawText(t, { x, y: H - (topo + sz * 0.82), size: sz, font })
    topo += sz * 1.18
  }

  linha(`DANFE SIMPLIFICADO  ·  NF-e ${d.numero}  Série ${d.serie}  ·  Emissão ${d.emissao}  ·  ${d.tipo}`, 6.2, bold, true)
  desenharBarras(page, d.chave, topo + 0.4 * MM)
  topo = Math.round((topo + 0.4 * MM) / DOT) * DOT + ALT_BARRA + 0.5 * MM
  linha(d.chave.replace(/(\d{4})(?=\d)/g, '$1 '), 6.4, mono, true)
  linha(`Protocolo de autorização: ${d.protocolo}`, 5.4, helv, true)
  linha(`Emitente: ${d.emitenteNome}  ·  CNPJ ${d.emitenteCnpj}  ·  IE ${d.emitenteIe}  ·  UF ${d.emitenteUf}`, 5.2, helv)
  linha(`Destinatário: ${d.destinatarioNome}  ·  UF ${d.destinatarioUf}`, 5.2, helv)
  const pedido = linhaPedido(extras)
  if (pedido) { topo += 0.4 * MM; linha(pedido, 6.4, bold) }
  if (topo > H - 0.8 * MM) throw new Error('rodapé DANFE estourou a etiqueta')

  // 3) código do operador: vertical, na margem DIREITA — só no espaço que sobra
  //    entre a página do ML reduzida e a borda da folha, nunca por cima dela
  const operador = winAnsi(String(extras.operador ?? '').trim())
  const margem = (W - lw) / 2
  if (operador && margem >= 6 * MM) {
    const txt = `OPERADOR ${operador}`
    const maxLarg = alt - 20 * MM
    let sz = 13
    while (bold.widthOfTextAtSize(txt, sz) > maxLarg && sz > 6) sz -= 0.5
    // girado 90°: a linha de base fica à direita das letras (altura da maiúscula ≈ 0,72 em)
    const x = W - margem / 2 + (sz * 0.72) / 2
    const y = RODAPE + (alt - bold.widthOfTextAtSize(txt, sz)) / 2
    page.drawText(txt, { x, y, size: sz, font: bold, rotate: degrees(90) })
  }

  out.setTitle(`Etiqueta + DANFE NF-e ${d.numero}`)
  return Buffer.from(await out.save())
}

function desenharBarras(page: PDFPage, chave: string, topo: number) {
  const larg = code128c(chave)
  const total = larg.reduce((a, b) => a + b, 0) * MODULO
  // alinha à grade de pontos da térmica (203 dpi): barra sem serrilhado
  let x = Math.round(((W - total) / 2) / DOT) * DOT
  const yTopo = Math.round(topo / DOT) * DOT
  let barra = true
  for (const m of larg) {
    if (barra) page.drawRectangle({ x, y: H - yTopo - ALT_BARRA, width: m * MODULO, height: ALT_BARRA, color: rgb(0, 0, 0) })
    x += m * MODULO
    barra = !barra
  }
}

// ── dados da nota pela API do ML ─────────────────────────────────────────
const dataBr = (iso: string | null | undefined, comHora = false): string => {
  if (!iso) return ''
  // a API manda UTC — issued_date com "Z", authorization_date SEM fuso (também UTC:
  // "2026-11-27T16:45:14" = 13:45:14 no DANFE do ML, conferido na NF 493)
  const d = /Z$|[+-]\d\d:?\d\d$/.test(iso) ? new Date(iso) : new Date(`${iso}Z`)
  if (isNaN(d.getTime())) return ''
  const p = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric',
    ...(comHora ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false } : {}),
  }).format(d)
  return p.replace(',', '')
}

/** Monta o DANFE a partir de GET /users/{seller}/invoices/shipments/{id}.
 *  Devolve null se a nota não estiver autorizada ou faltar a chave. */
export function danfeDaNotaMl(nf: Record<string, any>): DanfeSimplificado | null {
  const a = nf?.attributes ?? {}
  const chave = String(a.invoice_key ?? '')
  if (nf?.status !== 'authorized' || !chaveNfeValida(chave)) return null
  const emit = nf.issuer ?? {}
  const dest = nf.recipient ?? {}
  const devolucao = /return|devolu/i.test(String(nf.fiscal_data?.transaction_type ?? ''))
  return {
    chave,
    numero: String(nf.invoice_number ?? Number(chave.slice(25, 34))),
    serie: String(nf.invoice_series ?? Number(chave.slice(22, 25))),
    emissao: dataBr(nf.issued_date ?? a.invoice_creation_date),
    tipo: devolucao ? '0 - Entrada' : '1 - Saída',
    protocolo: [a.protocol, dataBr(a.authorization_date, true)].filter(Boolean).join(' '),
    emitenteNome: String(emit.name ?? ''),
    emitenteCnpj: String(emit.identifications?.cnpj ?? emit.identifications?.cpf ?? ''),
    emitenteIe: String(emit.identifications?.ie ?? ''),
    emitenteUf: String(emit.address?.state ?? ''),
    destinatarioNome: String(dest.name ?? ''),
    destinatarioUf: String(dest.address?.state ?? ''),
  }
}
