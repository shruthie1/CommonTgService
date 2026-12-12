import { Body, Controller, Delete, Get, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SubscribePayload, WebPushService } from './web-push.service';

@ApiTags('WebPush')
@Controller('push')
export class WebPushController {
  constructor(private readonly webPushService: WebPushService) {}

  @Get('vapid-public-key')
  @ApiOperation({ summary: 'Get VAPID public key for browser Web Push subscription' })
  async getVapidPublicKey() {
    return { publicKey: await this.webPushService.getVapidPublicKey() };
  }

  @Post('subscribe')
  @ApiOperation({ summary: 'Register or refresh a browser Web Push subscription per client' })
  subscribe(@Body() body: SubscribePayload) {
    return this.webPushService.upsertSubscription(body);
  }

  @Delete('unsubscribe')
  @ApiOperation({ summary: 'Remove a browser Web Push subscription' })
  unsubscribe(@Body() body: { endpoint: string; clientId?: string }) {
    return this.webPushService.removeSubscription(body?.endpoint, body?.clientId);
  }
}
