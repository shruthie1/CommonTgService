import { Body, Controller, Get, Post, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ConsumeWebChatCreditDto,
  OperatorUncreditWebChatDto,
  OperatorWebChatActionDto,
  UpsertWebChatStateDto,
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

  @Post('consume-credit')
  @ApiOperation({ summary: 'Atomically consume one call credit for a web-chat user' })
  consumeCredit(@Body() body: ConsumeWebChatCreditDto) {
    return this.webChatService.consumeCredit(body);
  }

  @Post('block')
  @ApiOperation({ summary: 'Operator: block a web-chat user with auditable reason (API key required)' })
  blockUser(@Body() body: OperatorWebChatActionDto) {
    return this.webChatService.blockUser(body);
  }

  @Post('unblock')
  @ApiOperation({ summary: 'Operator: unblock a web-chat user with auditable reason (API key required)' })
  unblockUser(@Body() body: OperatorWebChatActionDto) {
    return this.webChatService.unblockUser(body);
  }

  @Post('uncredit')
  @ApiOperation({ summary: 'Operator: revoke web-chat credits/amount with auditable recovery (API key required)' })
  uncreditUser(@Body() body: OperatorUncreditWebChatDto) {
    return this.webChatService.uncreditUser(body);
  }
}
