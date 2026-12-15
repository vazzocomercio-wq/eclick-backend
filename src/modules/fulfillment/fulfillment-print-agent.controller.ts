import { Controller, Get, Post, Body, Param, Headers, UnauthorizedException } from '@nestjs/common'
import { createHash, timingSafeEqual } from 'node:crypto'
import { Public } from '../../common/decorators/public.decorator'
import { CredentialsService } from '../credentials/credentials.service'
import { FulfillmentService } from './fulfillment.service'
import { FulfillmentQzService } from './fulfillment-qz.service'

export const PRINT_AGENT_PROVIDER = 'print_agent'
export const PRINT_AGENT_KEY = 'AGENT_TOKEN_SHA256'

/**
 * PROGRAMA DE IMPRESSÃO (computador da etiquetadora, sem navegador aberto).
 * Fala com o e-Click por um CÓDIGO próprio (só imprime: buscar a fila, devolver
 * o resultado e assinar o QZ Tray) — nunca com usuário/senha nem chave do banco.
 * Código: "eca_<orgId>_<segredo>"; guardamos só o SHA-256 do segredo.
 */
@Public()
@Controller('fulfillment/print-agent')
export class FulfillmentPrintAgentController {
  constructor(
    private readonly svc: FulfillmentService,
    private readonly qz: FulfillmentQzService,
    private readonly credentials: CredentialsService,
  ) {}

  private async org(token?: string): Promise<string> {
    const m = /^eca_([0-9a-f-]{36})_([0-9a-f]{64})$/.exec(token ?? '')
    if (!m) throw new UnauthorizedException('Código do programa de impressão inválido.')
    const salvo = await this.credentials.getDecryptedKey(m[1], PRINT_AGENT_PROVIDER, PRINT_AGENT_KEY).catch(() => null)
    const hash = createHash('sha256').update(m[2]).digest('hex')
    if (!salvo || salvo.length !== hash.length || !timingSafeEqual(Buffer.from(salvo), Buffer.from(hash))) {
      throw new UnauthorizedException('Código do programa de impressão inválido ou trocado.')
    }
    return m[1]
  }

  @Get('jobs')
  async jobs(@Headers('x-print-agent') t?: string) {
    return this.svc.printJobsProximos(await this.org(t))
  }

  @Post('jobs/:id/resultado')
  async resultado(@Headers('x-print-agent') t: string | undefined, @Param('id') id: string, @Body() body: { ok: boolean; erro?: string | null; impressora?: string | null }) {
    return this.svc.printJobResultado(await this.org(t), id, { ok: body?.ok === true, erro: body?.erro ?? null, impressora: body?.impressora ?? null })
  }

  @Get('qz/certificado')
  async certificado(@Headers('x-print-agent') t?: string) {
    const orgId = await this.org(t)
    return { certificate: await this.qz.certificado(orgId, orgId) }
  }

  @Post('qz/assinar')
  async assinar(@Headers('x-print-agent') t: string | undefined, @Body() body: { toSign: string }) {
    const orgId = await this.org(t)
    return { signature: await this.qz.assinar(orgId, orgId, body?.toSign) }
  }
}
