import { Body, Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ReviewAlertsService, SubscribeBody } from './review-alerts.service';

/**
 * Operator review alerts (docs/design/2026-12-26-review-push-alerts.md). Every route needs the API key (or an
 * allowlisted IP) through the global AuthGuard: /review-alerts is not an origin-only path, unlike /push.
 */
@ApiTags('ReviewAlerts')
@Controller('review-alerts')
export class ReviewAlertsController {
    constructor(private readonly service: ReviewAlertsService) {}

    @Get('key')
    @ApiOperation({ summary: 'VAPID public key for the operator alert subscription' })
    key() {
        return this.service.publicKey();
    }

    @Post('subscribe')
    @HttpCode(200)
    @ApiOperation({ summary: 'Turn review alerts on for this phone ({endpoint, keys:{p256dh, auth}})' })
    subscribe(@Body() body: SubscribeBody) {
        return this.service.subscribe(body);
    }

    @Post('unsubscribe')
    @HttpCode(200)
    @ApiOperation({ summary: 'Turn review alerts off for this phone ({endpoint})' })
    unsubscribe(@Body() body: { endpoint?: unknown }) {
        return this.service.unsubscribe(body);
    }

    @Post('test')
    @HttpCode(200)
    @ApiOperation({ summary: 'Send one test alert to this phone only ({endpoint})' })
    test(@Body() body: { endpoint?: unknown }) {
        return this.service.test(body);
    }
}
