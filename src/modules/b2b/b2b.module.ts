import { Module } from '@nestjs/common'
import { ActiveBridgeModule } from '../active-bridge/active-bridge.module'
import { StockModule } from '../stock/stock.module'
import { B2bController, B2bPublicController } from './b2b.controller'
import { B2bService } from './b2b.service'

/** Portal de pedidos para farms e revendedores, por loja. */
@Module({
  imports:     [ActiveBridgeModule, StockModule],
  controllers: [B2bPublicController, B2bController],
  providers:   [B2bService],
})
export class B2bModule {}
