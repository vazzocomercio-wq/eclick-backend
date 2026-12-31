import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common'
import { OrderStatusService } from '../fulfillment/order-status.service'
import { InternalKeyGuard } from './internal-key.guard'

/** Consulta do atendimento (Active) — só leitura, chave interna. */
@Controller('internal/order-status')
@UseGuards(InternalKeyGuard)
export class InternalOrderStatusController {
  constructor(private readonly orders: OrderStatusService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  async find(@Body() body: { saas_org_id?: string; reference?: string; phone?: string | null }) {
    if (!body?.saas_org_id || !body?.reference) throw new BadRequestException('saas_org_id e reference obrigatórios')
    return { order: await this.orders.find(body.saas_org_id, String(body.reference), body.phone ?? null) }
  }
}
