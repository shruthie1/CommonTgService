import { Body, Controller, HttpCode, Param, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { PaymentUncreditService, UNCREDIT_REASONS } from './payment-uncredit.service';

/**
 * Uncredit / Recredit one credited payment (owner 2026-11-08), Credit one held payment by hand (owner 2026-12-26; tg-platform docs/design/2026-11-08-payment-uncredit.md).
 * Called by tg-chats with the CMS x-api-key; protected by the global AuthGuard like other CMS routes.
 * No vcui / payment-local route is touched.
 */
@ApiTags('payment-proofs')
@Controller('payment-proofs')
export class PaymentUncreditController {
    constructor(private readonly service: PaymentUncreditService) {}

    @Post(':proofId/uncredit')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Void ONE credited payment: Postgres payment_void (out of revenue; payer taken back only if it was the day\'s last), ' +
            'stats2 day marker, the profile\'s userData credit/tier, review stamp fake. Idempotent (changed:false). ' +
            '409 fake_marked | call_in_progress (retry with force) | pg_row_pending | ambiguous_match | already_voided | uncredit_in_progress | proof_too_old (row older than 6 days, TTL 7); 502 {failedAt, compensated}',
    })
    @ApiParam({ name: 'proofId', description: '<clientId>-<chatId>-<telegramMsgId>' })
    @ApiBody({
        schema: {
            type: 'object', required: ['reason'],
            properties: {
                reason: { type: 'string', enum: [...UNCREDIT_REASONS] },
                note: { type: 'string', description: "required for 'other'" },
                by: { type: 'string', description: "default 'tg-chats'" },
                force: { type: 'boolean', description: 'uncredit during a live show (treated as delivered)' },
            },
        },
    })
    uncredit(@Param('proofId') proofId: string, @Body() body: { reason?: string; note?: string; by?: string; force?: boolean }) {
        return this.service.uncredit(proofId, body ?? {});
    }

    @Post(':proofId/credit')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Credit ONE held payment screenshot by hand (owner 2026-12-26): proof served fields + handCredit journal, stats2 day marker, ' +
            'Postgres payment_event (source screenshot) + daily counters, the persona\'s userData credit. tg-aut then treats the screenshot as credited. ' +
            'Money only: no message, no call. Idempotent (changed:false). 409 already_credited | credit_in_progress | fake_marked | blocked | no_user_row | ' +
            'fake_verdict | not_held | amount_missing | over_limit | amount_too_small | proof_too_old; 502 {failedAt} (press Credit again to finish)',
    })
    @ApiParam({ name: 'proofId', description: '<clientId>-<chatId>-<telegramMsgId>' })
    @ApiBody({ schema: { type: 'object', properties: {
        by: { type: 'string', description: "default 'tg-chats'" },
        confirmGenuine: { type: 'boolean', description: 'the owner checked the bank: credit it although the bot asked for proof or blocked it as fake' },
    } } })
    credit(@Param('proofId') proofId: string, @Body() body: { by?: string; confirmGenuine?: boolean }) {
        return this.service.credit(proofId, body ?? {});
    }

    @Post(':proofId/recredit')
    @HttpCode(200)
    @ApiOperation({ summary: 'Undo an Uncredit: userData, stats2, Postgres payment_unvoid, review stamp back. Idempotent (changed:false). 409 proof_too_old (row older than 6 days, TTL 7)' })
    @ApiParam({ name: 'proofId' })
    @ApiBody({ schema: { type: 'object', properties: { by: { type: 'string', description: "default 'tg-chats'" } } } })
    recredit(@Param('proofId') proofId: string, @Body() body: { by?: string }) {
        return this.service.recredit(proofId, body ?? {});
    }
}
