import { Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { ClientChannelsService } from './client-channels.service';

/** Internal (API key / allowlisted IP via the global AuthGuard). Not an origin-only path. */
@ApiTags('client-channels')
@Controller('client-channels')
export class ClientChannelsController {
    constructor(private readonly service: ClientChannelsService) {}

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
}
