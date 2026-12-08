/**
 * A libsignal (criptografia do WhatsApp, dependência do Baileys) faz
 * `console.info("Closing session:", session)` e afins, despejando o objeto da
 * sessão INTEIRO no stdout — incluindo `privKey`. No Railway isso ia parar nos
 * logs (achado em 08/12/2026). Aqui trocamos essas linhas por um aviso curto,
 * sem o objeto. Importar ANTES do Baileys (primeira linha do index.ts).
 */
const PREFIXOS_LIBSIGNAL = [
  'Closing session',
  'Opening session',
  'Removing old closed session',
  'Session already closed',
  'Session already open',
  'Migrating session to',
  'Closing open session in favor of incoming prekey bundle',
  'Decrypted message with closed session',
  'V1 session storage migration error',
  'Unhandled bucket type',
] as const

type ConsoleFn = (...args: unknown[]) => void

function filtrar(original: ConsoleFn): ConsoleFn {
  return (...args: unknown[]) => {
    const first = args[0]
    if (typeof first === 'string') {
      const prefixo = PREFIXOS_LIBSIGNAL.find((p) => first.startsWith(p))
      if (prefixo) {
        // Só a frase, nunca o objeto (que carrega as chaves).
        original(`[libsignal] ${prefixo}`)
        return
      }
    }
    original(...args)
  }
}

console.info = filtrar(console.info.bind(console))
console.warn = filtrar(console.warn.bind(console))
console.error = filtrar(console.error.bind(console))
console.log = filtrar(console.log.bind(console))
