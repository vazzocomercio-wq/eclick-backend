import {
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataTypeMap,
  BufferJSON,
  initAuthCreds,
  proto,
} from '@whiskeysockets/baileys'
import { getSupabase } from '../supabase.js'

/**
 * Persistência do auth state Baileys em `public.channels.credentials.baileys_auth`.
 *
 * Substitui `useMultiFileAuthState` (filesystem) por UPDATE no jsonb da row do canal.
 * Schema do jsonb:
 *
 *   credentials.baileys_auth = {
 *     creds: <AuthenticationCreds serializado com BufferJSON>,
 *     keys: {
 *       'pre-key':                { [id]: <SignalDataTypeMap['pre-key']> },
 *       'session':                { [id]: <SignalDataTypeMap['session']> },
 *       'sender-key':             { [id]: <...> },
 *       'app-state-sync-key':     { [id]: <...> },
 *       'app-state-sync-version': { [id]: <...> },
 *       'sender-key-memory':      { [id]: <...> },
 *     }
 *   }
 *
 * BufferJSON.replacer/reviver é OBRIGATÓRIO — JSON.stringify nativo perde
 * Buffer/Map binários (curve25519 keys) e a sessão quebra silenciosamente.
 */

type KeyType = keyof SignalDataTypeMap
type KeyMap = { [type in KeyType]?: { [id: string]: SignalDataTypeMap[type] | null } }

interface PersistedAuth {
  creds: AuthenticationCreds
  keys: KeyMap
}

export interface BaileysAuthHandle {
  state: AuthenticationState
  saveCreds: () => Promise<void>
  /** Espera a gravação pendente terminar (antes de encerrar o processo). */
  flush: () => Promise<void>
  /** Limpa todo o auth state (usado em DisconnectReason.loggedOut). */
  clear: () => Promise<void>
}

export async function loadAuthState(channelId: string): Promise<BaileysAuthHandle> {
  const supabase = getSupabase()

  const { data, error } = await supabase
    .from('channels')
    .select('credentials')
    .eq('id', channelId)
    .maybeSingle()

  if (error) {
    throw new Error(`loadAuthState(${channelId}): ${error.message}`)
  }

  const stored = (data?.credentials as { baileys_auth?: unknown } | null)
    ?.baileys_auth as PersistedAuth | undefined

  const creds: AuthenticationCreds = stored?.creds
    ? (JSON.parse(JSON.stringify(stored.creds), BufferJSON.reviver) as AuthenticationCreds)
    : initAuthCreds()

  const keys: KeyMap = stored?.keys
    ? (JSON.parse(JSON.stringify(stored.keys), BufferJSON.reviver) as KeyMap)
    : {}

  // Persiste o jsonb inteiro (replace). KeyMap em memória JÁ é o estado completo.
  //
  // FILA (fix "Aguardando mensagem", 08/12/2026): antes cada keys.set disparava
  // um persist() em paralelo. Como cada um lê a row, mescla e regrava o jsonb
  // INTEIRO, uma gravação que tirou a foto antes podia terminar DEPOIS e apagar
  // chaves mais novas. No restart o worker voltava com contadores velhos
  // ("MessageCounterError: Key used already") e o celular não abria as
  // mensagens. Agora: 1 gravação por vez; pedidos que chegam durante uma
  // gravação viram UMA gravação seguinte (sempre do estado mais novo); falha
  // de rede tenta de novo em vez de perder a chave calada.
  let writing: Promise<void> | null = null
  let dirty = false

  async function writeOnce(): Promise<void> {
    const serialized: PersistedAuth = JSON.parse(
      JSON.stringify({ creds, keys }, BufferJSON.replacer),
    ) as PersistedAuth

    // Mescla baileys_auth no credentials existente (não sobrescreve outros campos).
    const { data: row, error: readErr } = await supabase
      .from('channels')
      .select('credentials')
      .eq('id', channelId)
      .maybeSingle()
    if (readErr) throw new Error(readErr.message)

    const current =
      ((row?.credentials as Record<string, unknown> | null) ?? {}) as Record<string, unknown>

    const merged = { ...current, baileys_auth: serialized }

    const { error: upErr } = await supabase
      .from('channels')
      .update({ credentials: merged })
      .eq('id', channelId)
    if (upErr) throw new Error(upErr.message)
  }

  async function drain(): Promise<void> {
    let falhas = 0
    while (dirty) {
      dirty = false
      try {
        await writeOnce()
        falhas = 0
      } catch (err) {
        dirty = true
        falhas++
        // eslint-disable-next-line no-console
        console.warn(
          `[baileys-auth] persist(${channelId}) falhou (tentativa ${falhas}): ${err instanceof Error ? err.message : String(err)}`,
        )
        // Desiste desta rodada; a próxima chamada a persist() tenta de novo
        // (dirty continua true, então o estado novo não se perde).
        if (falhas >= 5) return
        await new Promise((r) => setTimeout(r, 1000 * falhas))
      }
    }
  }

  function persist(): Promise<void> {
    dirty = true
    if (!writing) {
      writing = drain().finally(() => {
        writing = null
      })
    }
    return writing
  }

  async function flush(): Promise<void> {
    while (writing) await writing
  }

  const state: AuthenticationState = {
    creds,
    keys: {
      get: async (type, ids) => {
        const bucket = (keys[type] ?? {}) as Record<string, unknown>
        const out: Record<string, unknown> = {}
        for (const id of ids) {
          let v = bucket[id]
          // app-state-sync-key precisa vir como proto (não plain JSON)
          if (type === 'app-state-sync-key' && v) {
            v = proto.Message.AppStateSyncKeyData.fromObject(v as object)
          }
          if (v !== undefined && v !== null) out[id] = v
        }
        return out as never
      },
      set: async (data) => {
        for (const typeStr of Object.keys(data)) {
          const type = typeStr as KeyType
          const bucket = (keys[type] ??= {}) as Record<string, unknown>
          const records = (data[type] ?? {}) as Record<string, unknown>
          for (const id of Object.keys(records)) {
            const v = records[id]
            if (v === null || v === undefined) {
              delete bucket[id]
            } else {
              bucket[id] = v
            }
          }
        }
        // NÃO espera o banco: o estado em memória já é o oficial e a fila
        // grava em seguida (flush() no stop cobre o SIGTERM). Esperar aqui
        // segurava o sock.sendMessage ~centenas de ms DEPOIS de a mensagem
        // já ter saído — o retry do celular chegava antes de o worker saber
        // o que tinha enviado (visto em produção 08/12, msg 3EB07DDD…).
        void persist()
      },
    },
  }

  return {
    state,
    saveCreds: persist,
    flush,
    clear: async () => {
      // Espera gravação em curso, senão ela recriaria o baileys_auth apagado.
      await flush()
      const { data: row } = await supabase
        .from('channels')
        .select('credentials')
        .eq('id', channelId)
        .maybeSingle()
      const current =
        ((row?.credentials as Record<string, unknown> | null) ?? {}) as Record<string, unknown>
      delete current.baileys_auth
      await supabase
        .from('channels')
        .update({ credentials: current })
        .eq('id', channelId)
    },
  }
}
