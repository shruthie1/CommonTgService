import { Controller, Get, HttpCode, Inject, NotFoundException, Param, Post, forwardRef } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { Model } from 'mongoose';
import { BufferClientService } from '../buffer-clients/buffer-client.service';
import { maskMobile } from '../monitor/monitor-util';
import { CLIENT_CHANNEL_MODEL, ClientChannelDocument } from './client-channel.schema';
import type { OwnerTtlResult } from './client-channel-create';
import { ClientChannelsService } from './client-channels.service';

/** Internal (API key / allowlisted IP via the global AuthGuard). Not an origin-only path. */
@ApiTags('client-channels')
@Controller('client-channels')
export class ClientChannelsController {
    constructor(
        private readonly service: ClientChannelsService,
        @InjectModel(CLIENT_CHANNEL_MODEL) private readonly model: Model<ClientChannelDocument>,
        @Inject(forwardRef(() => BufferClientService)) private readonly bufferClientService: BufferClientService,
    ) {}

    @Post(':clientId')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Per-client channel, one client per call (owner 2026-12-07). Pick a dormant non-Indian owner (bot-repair picker), '
            + 'create a broadcast channel, set <persona>_vc_<n>, add the CMS bot as admin, verify, then write clientChannels. '
            + 'Nothing is posted. Active doc already present: returned unchanged. 409 while another run is in progress.',
    })
    @ApiParam({ name: 'clientId' })
    run(@Param('clientId') clientId: string) {
        return this.service.run(clientId);
    }

    /** Active channel username + id for a client (tg-aut / promote boot). Never returns the owner mobile. */
    @Get('active/:clientId')
    @ApiOperation({ summary: 'Active channel of a client: { clientId, username, channelId }, both null when none.' })
    @ApiParam({ name: 'clientId' })
    active(@Param('clientId') clientId: string) {
        return this.service.activeFor(clientId);
    }

    @Post(':clientId/clear-ttl')
    @HttpCode(200)
    @ApiOperation({
        summary: 'Auto-delete off on the client\'s active channel (owner 2026-12-07): owner session (same guards and lease as '
            + 'creation) reads ttl_period, SetHistoryTTL(0) when set, reads it again. Returns before/after and the owner default TTL.',
    })
    @ApiParam({ name: 'clientId' })
    async clearTtl(@Param('clientId') clientId: string): Promise<OwnerTtlResult & { clientId: string; username: string; owner: string }> {
        const doc = await this.model.findOne({ clientId, status: 'active' }, { username: 1, ownerMobile: 1 }).lean().exec();
        if (!doc?.username || !doc.ownerMobile) throw new NotFoundException(`no active owned channel for ${clientId}`);
        const result = await this.bufferClientService.clearOwnedChannelTtl(doc.ownerMobile, doc.username);
        return { clientId, username: doc.username, owner: maskMobile(doc.ownerMobile), ...result };
    }
}
