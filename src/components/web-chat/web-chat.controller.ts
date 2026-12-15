import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SendRateLimitGuard } from '../../guards/send-rate-limit.guard';
import {
  ConsumeWebChatCreditDto,
  UpsertWebChatStateDto,
  VerifyWebChatPaymentDto,
  WebChatService,
} from './web-chat.service';

@ApiTags('WebChat')
@Controller('web-chat')
export class WebChatController {
  constructor(private readonly webChatService: WebChatService) {}

  @Get('state')
  @ApiOperation({ summary: 'Get anonymous web-chat user state for a client' })
  getState(
    @Query('webUserId') webUserId: string,
    @Query('clientId') clientId: string,
  ) {
    return this.webChatService.getState(webUserId, clientId);
  }

  @Post('state')
  @ApiOperation({ summary: 'Create or update anonymous web-chat user state' })
  upsertState(@Body() body: UpsertWebChatStateDto) {
    return this.webChatService.upsertState(body);
  }

  @Post('verify-payment')
  @UseGuards(SendRateLimitGuard)
  @ApiOperation({ summary: 'Verify a UPI payment screenshot for a web-chat user' })
  verifyPayment(@Body() body: VerifyWebChatPaymentDto) {
    return this.webChatService.verifyPayment(body);
  }

  @Post('consume-credit')
  @ApiOperation({ summary: 'Atomically consume one call credit for a web-chat user' })
  consumeCredit(@Body() body: ConsumeWebChatCreditDto) {
    return this.webChatService.consumeCredit(body);
  }
}
