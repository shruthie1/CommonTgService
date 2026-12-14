import { Controller, Get, Post, Body, Param, Query, BadRequestException, Res, Req, Delete, Put, UseInterceptors, UploadedFile, Patch, ParseArrayPipe } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiParam, ApiBody, ApiResponse, ApiConsumes } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { TelegramService } from './Telegram.service';
import {
    SendMediaDto,
    SendMediaAlbumDto,
    GroupSettingsDto,
    GroupMemberOperationDto,
    AdminOperationDto,
    ChatCleanupDto,
    PrivacySettingsDto,
    ProfilePhotoDto,
    ScheduleMessageDto,
    BatchProcessDto,
    BatchOperationType,
    ForwardBatchDto,
    ContactExportImportDto,
    ContactBlockListDto,
    AddContactsDto,
    MediaType,
    createGroupDto,
    ViewOnceMediaDto,
    MediaSourceType,
    CreateTgBotDto
} from './dto';
import { MediaMetadataDto } from './dto/metadata-operations.dto';
import { CreateChatFolderDto } from './dto/create-chat-folder.dto';
import { MediaAlbumOptions } from './types/telegram-types';
import { ChatStatistics } from './manager/types';
import { ConnectionStatusDto, GetClientOptionsDto } from './dto/connection-management.dto';
import { FileInterceptor } from '@nestjs/platform-express';
import * as multer from 'multer';
import axios from 'axios';
import { connectionManager } from './utils/connection-manager';
import { RedisClient } from '../../utils/redisClient';
import { getTelegramCredentialPool } from './utils/tg-config';
import { SearchMessagesDto, SearchMessagesResponseDto } from './dto/message-search.dto';
import { DeleteHistoryDto } from './dto/delete-chat.dto';
import { UpdateUsernameDto } from './dto/update-username.dto';
import { SendTgMessageDto } from './dto/send-message.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import bigInt from 'big-integer';

type ThumbnailMode = 'url' | 'base64' | 'none';
type ParsedByteRange = { start: number; end: number; length: number };

const MEDIA_HTTP_MAX_LIMIT = 200;
const INLINE_THUMBNAIL_HTTP_MAX_LIMIT = 50;

@Controller('telegram')
@ApiTags('Telegram')
export class TelegramController {
    constructor(private readonly telegramService: TelegramService) {}

    private parseIntegerQuery(
        value: unknown,
        name: string,
        options: { required?: boolean; min?: number; max?: number } = {}
    ): number | undefined {
        const { required = false, min = 1, max = Number.MAX_SAFE_INTEGER } = options;
        const rawValue = Array.isArray(value) ? value[0] : value;

        if (rawValue === undefined || rawValue === null || rawValue === '') {
            if (required) throw new BadRequestException(`${name} is required`);
            return undefined;
        }

        const valueText = String(rawValue).trim();
        if (!/^\d+$/.test(valueText)) {
            throw new BadRequestException(`${name} must be an integer`);
        }

        const parsed = Number(valueText);
        if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
            throw new BadRequestException(`${name} must be between ${min} and ${max}`);
        }

        return parsed;
    }

    private parseBooleanQuery(value: unknown, name: string): boolean | undefined {
        const rawValue = Array.isArray(value) ? value[0] : value;
        if (rawValue === undefined || rawValue === null || rawValue === '') return undefined;

        const valueText = String(rawValue).trim().toLowerCase();
        if (['true', '1', 'yes'].includes(valueText)) return true;
        if (['false', '0', 'no'].includes(valueText)) return false;
        throw new BadRequestException(`${name} must be a boolean`);
    }

    private parseThumbnailMode(value: unknown): ThumbnailMode {
        const rawValue = Array.isArray(value) ? value[0] : value;
        if (rawValue === undefined || rawValue === null || rawValue === '') return 'url';

        const mode = String(rawValue).trim().toLowerCase();
        if (mode === 'url' || mode === 'base64' || mode === 'none') return mode;
        throw new BadRequestException('thumbnailMode must be one of: url, base64, none');
    }

    private sanitizeFilename(filename: string): string {
        const sanitized = (filename || 'media.bin').replace(/[\r\n"]/g, '_').trim();
        return (sanitized || 'media.bin').slice(0, 180);
    }

    private getRequestBaseUrl(req: Request): string {
        const forwardedProto = req.headers['x-forwarded-proto'];
        const forwardedHost = req.headers['x-forwarded-host'];
        const proto = Array.isArray(forwardedProto)
            ? forwardedProto[0]
            : forwardedProto || req.protocol || 'http';
        const host = Array.isArray(forwardedHost)
            ? forwardedHost[0]
            : forwardedHost || req.get('host');

        return host ? `${proto}://${host}` : '';
    }

    private getRequestApiKey(req: Request, queryApiKey?: string): string | undefined {
        if (queryApiKey) return queryApiKey;

        const authQueryApiKey = (req as Request & { authQueryApiKey?: string }).authQueryApiKey;
        if (authQueryApiKey) return authQueryApiKey;

        const originalUrl = req.originalUrl || req.url || '';
        try {
            const parsed = new URL(originalUrl, 'http://internal.local');
            return parsed.searchParams.get('apiKey')
                || parsed.searchParams.get('apikey')
                || parsed.searchParams.get('api_key')
                || undefined;
        } catch {
            return undefined;
        }
    }

    private parseRangeHeader(range: string, fileSize: number): ParsedByteRange | null {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!match || fileSize <= 0) return null;

        const [, startText, endText] = match;
        if (!startText && !endText) return null;

        let start: number;
        let end: number;

        if (!startText) {
            const suffixLength = Number(endText);
            if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
            start = Math.max(fileSize - suffixLength, 0);
            end = fileSize - 1;
        } else {
            start = Number(startText);
            end = endText ? Number(endText) : fileSize - 1;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
        }

        if (start < 0 || end < 0 || start > end || start >= fileSize || end >= fileSize) {
            return null;
        }

        return { start, end, length: end - start + 1 };
    }

    private sendRangeNotSatisfiable(res: Response, fileSize: number) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`);
        return res.end();
    }

    private waitForDrainOrClose(res: Response): Promise<void> {
        return new Promise((resolve, reject) => {
            const cleanup = () => {
                res.off('drain', onDrain);
                res.off('close', onClose);
                res.off('error', onError);
            };
            const onDrain = () => {
                cleanup();
                resolve();
            };
            const onClose = () => {
                cleanup();
                resolve();
            };
            const onError = (error: Error) => {
                cleanup();
                reject(error);
            };
            res.once('drain', onDrain);
            res.once('close', onClose);
            res.once('error', onError);
        });
    }

    private async writeResponseChunk(res: Response, chunk: Buffer): Promise<boolean> {
        if (res.destroyed) return false;
        if (!chunk.length) return true;
        if (res.write(chunk)) return true;
        await this.waitForDrainOrClose(res);
        return !res.destroyed;
    }

    private isNotFoundMediaError(error: any): boolean {
        const message = String(error?.message || error || '');
        return message.includes('FILE_REFERENCE_EXPIRED') || message.toLowerCase().includes('not found');
    }

    private isUnsupportedMediaError(error: any): boolean {
        return String(error?.message || error || '').toLowerCase().includes('unsupported media type');
    }

    private isUnavailableThumbnailError(error: any): boolean {
        const message = String(error?.message || error || '').toLowerCase();
        return this.isNotFoundMediaError(error) || message.includes('not available');
    }

    @Get('connect/:mobile')
    @ApiOperation({ summary: 'Connect to Telegram' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'autoDisconnect', description: 'Whether to auto disconnect the client after period of inactivity', required: false, type: Boolean, default: true })
    @ApiQuery({ name: 'handler', description: 'Whether to use event handler', required: false, type: Boolean, default: true })
    @ApiResponse({ type: Object, schema: { properties: { message: { type: 'string' } } } })
    async connect(
        @Param('mobile') mobile: string,
        @Query('autoDisconnect') autoDisconnect?: boolean,
        @Query('handler') handler?: boolean,
    ): Promise<{ message: string }> {
        const options: GetClientOptionsDto = { autoDisconnect, handler };
        await this.telegramService.connect(mobile, options);
        return { message: 'Connected successfully' };
    }

    @Get('disconnect/:mobile')
    @ApiOperation({ summary: 'Disconnect from Telegram' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object, schema: { properties: { message: { type: 'string' } } } })
    async disconnect(@Param('mobile') mobile: string): Promise<{ message: string }> {
        await this.telegramService.disconnect(mobile);
        return { message: 'Disconnected successfully' };
    }

    @Get('disconnect-all')
    @ApiOperation({ summary: 'Disconnect all clients' })
    @ApiResponse({ type: Object, schema: { properties: { message: { type: 'string' } } } })
    async disconnectAll(): Promise<{ message: string }> {
        await this.telegramService.disconnectAll();
        return { message: 'All clients disconnected successfully' };
    }

    @Get('connection/stats')
    @ApiOperation({ summary: 'Get connection statistics' })
    getConnectionStats() {
        return this.telegramService.getConnectionStats();
    }

    @Get('connection/state/:mobile')
    @ApiOperation({ summary: 'Get connection state for a client' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: ConnectionStatusDto })
    getClientState(@Param('mobile') mobile: string): ConnectionStatusDto | undefined {
        return this.telegramService.getClientState(mobile);
    }

    @Get('connection/count')
    @ApiOperation({ summary: 'Get active connection count' })
    @ApiResponse({ type: Number })
    getActiveConnectionCount(): number {
        return this.telegramService.getActiveConnectionCount();
    }

    @Get('me/:mobile')
    @ApiOperation({ summary: 'Get current user profile' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getMe(@Param('mobile') mobile: string) {
        return this.telegramService.getMe(mobile);
    }

    @Get('entity/:mobile/:entity')
    @ApiOperation({ summary: 'Get Entity profile' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiParam({ name: 'entity', description: 'Entity identifier', required: true })
    @ApiResponse({ type: Object })
    async getEntity(@Param('mobile') mobile: string, @Param('entity') entity: string) {
        return this.telegramService.getEntity(mobile, entity);
    }

    @Post('profile/update/:mobile')
    @ApiOperation({ summary: 'Update profile information' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: UpdateProfileDto })
    @ApiResponse({ type: Object })
    async updateProfile(@Param('mobile') mobile: string, @Body() updateProfileDto: UpdateProfileDto) {
        return this.telegramService.updateNameandBio(mobile, updateProfileDto.firstName, updateProfileDto.about);
    }

    @Post('profile/photo/:mobile')
    @ApiOperation({ summary: 'Set profile photo' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: ProfilePhotoDto })
    @ApiResponse({ type: Object })
    async setProfilePhoto(@Param('mobile') mobile: string, @Body() photoDto: ProfilePhotoDto) {
        return this.telegramService.setProfilePic(mobile, photoDto.name);
    }

    @Delete('profile/photos/:mobile')
    @ApiOperation({ summary: 'Delete all profile photos' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async deleteProfilePhotos(@Param('mobile') mobile: string) {
        return this.telegramService.deleteProfilePhotos(mobile);
    }

    @Get('messages/:mobile')
    @ApiOperation({ summary: 'Get chat messages with pagination' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', required: true })
    @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Number of messages per page (default: 8)' })
    @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Message ID offset for cursor-based pagination (use nextOffsetId from previous response)' })
    @ApiResponse({ type: Object })
    async getMessages(@Param('mobile') mobile: string, @Query('chatId') chatId: string, @Query('limit') limit?: number, @Query('offset') offset?: number) {
        return this.telegramService.getMessages(mobile, chatId, limit, offset);
    }

    @Post('message/:mobile')
    @ApiOperation({ summary: 'Send a Telegram message as a user' })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the user account to send the message from', required: true })
    @ApiBody({ type: SendTgMessageDto })
    @ApiResponse({ type: Object })
    async sendMessage(@Param('mobile') mobile: string, @Body() dto: SendTgMessageDto) {
        return this.telegramService.sendMessage(mobile, dto);
    }

    @Post('messages/forward/:mobile')
    @ApiOperation({ summary: 'Forward messages' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: ForwardBatchDto })
    @ApiResponse({ type: Object })
    async forwardMessage(@Param('mobile') mobile: string, @Body() forwardDto: ForwardBatchDto) {
        return this.telegramService.forwardBulkMessages(mobile, forwardDto.fromChatId, forwardDto.toChatId, forwardDto.messageIds);
    }

    @Post('batch-process/:mobile')
    @ApiOperation({ summary: 'Process operations in batches' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: BatchProcessDto })
    @ApiResponse({ type: Object })
    async processBatchMessages(@Param('mobile') mobile: string, @Body() batchOp: BatchProcessDto) {
        return this.telegramService.processBatch(
            batchOp.items,
            batchOp.batchSize || 20,
            async (batch) => {
                switch (batchOp.operation) {
                    case BatchOperationType.FORWARD:
                        for (const item of batch) {
                            if ('messageId' in item && item.fromChatId && item.toChatId) {
                                await this.telegramService.forwardMessage(mobile, item.toChatId, item.fromChatId, item.messageId);
                            }
                        }
                        break;
                    case BatchOperationType.DELETE:
                        for (const item of batch) {
                            await this.telegramService.deleteChat(mobile, { peer: item.chatId, justClear: true });
                        }
                        break;
                    default:
                        throw new BadRequestException('Unsupported batch operation');
                }
            },
            batchOp.delayMs
        );
    }

    @Get('messages/search/:mobile')
    @ApiOperation({ summary: 'Search messages in Telegram', description: 'Search for messages in a specific chat or globally across all chats' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ type: SearchMessagesDto })
    @ApiResponse({ type: SearchMessagesResponseDto })
    async searchMessages(@Param('mobile') mobile: string, @Query() queryParams: SearchMessagesDto): Promise<SearchMessagesResponseDto> {
        return this.telegramService.searchMessages(mobile, queryParams);
    }

    @Get('channels/:mobile')
    @ApiOperation({ summary: 'Get channel information' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'includeIds', required: false, type: Boolean })
    @ApiResponse({ type: Object })
    async getChannelInfo(@Param('mobile') mobile: string, @Query('includeIds') includeIds?: boolean) {
        return this.telegramService.getChannelInfo(mobile, includeIds);
    }

    @Post('forwardMediatoMe/:mobile')
    @ApiOperation({ summary: 'Forward media messages to me' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'channel', description: 'Channel username or ID', required: false })
    @ApiQuery({ name: 'fromChatId', description: 'Source chat ID to forward messages from', required: false })
    @ApiResponse({ type: Object })
    async forwardMedia(@Param('mobile') mobile: string, @Query('channel') channel?: string, @Query('fromChatId') fromChatId?: string) {
        await connectionManager.getClient(mobile, { autoDisconnect: false, handler: false });
        return this.telegramService.forwardMedia(mobile, channel, fromChatId);
    }

    @Post('channels/leave/:mobile')
    @ApiOperation({ summary: 'Leave channel' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'channel', description: 'Channel ID/username', required: true })
    @ApiResponse({ type: Object })
    async leaveChannel(@Param('mobile') mobile: string, @Query('channel') channel: string) {
        return this.telegramService.leaveChannel(mobile, channel);
    }

    @Patch('username/:mobile')
    @ApiOperation({ summary: 'Update the Telegram username of a user' })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the user whose username should be updated', required: true })
    @ApiBody({ type: UpdateUsernameDto })
    @ApiResponse({ type: Object })
    async updateUsername(@Param('mobile') mobile: string, @Body() updateUsernameDto: UpdateUsernameDto) {
        return this.telegramService.updateUsername(mobile, updateUsernameDto.newUsername);
    }

    @Post('2fa/:mobile')
    @ApiOperation({ summary: 'Setup two-factor authentication' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async setup2FA(@Param('mobile') mobile: string) {
        return this.telegramService.set2Fa(mobile);
    }

    @Post('privacy/:mobile')
    @ApiOperation({ summary: 'Update privacy settings' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async updatePrivacy(@Param('mobile') mobile: string) {
        return this.telegramService.updatePrivacy(mobile);
    }

    @Post('privacy/batch/:mobile')
    @ApiOperation({ summary: 'Update multiple privacy settings' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: PrivacySettingsDto })
    @ApiResponse({ type: Object })
    async updatePrivacyBatch(@Param('mobile') mobile: string, @Body() settings: PrivacySettingsDto) {
        return this.telegramService.updatePrivacyBatch(mobile, settings);
    }

    @Get('sessions/:mobile')
    @ApiOperation({ summary: 'Get active sessions' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getActiveSessions(@Param('mobile') mobile: string) {
        return this.telegramService.getAuths(mobile);
    }

    @Delete('sessions/:mobile')
    @ApiOperation({ summary: 'Terminate other sessions' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async terminateOtherSessions(@Param('mobile') mobile: string) {
        return this.telegramService.removeExternalLoginSessions(mobile);
    }

    @Post('sessions/new/:mobile')
    @ApiOperation({ summary: 'Create new session' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async createNewSession(@Param('mobile') mobile: string) {
        return this.telegramService.createNewSession(mobile);
    }

    @Get('session/info/:mobile')
    @ApiOperation({ summary: 'Get session information' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getSessionInfo(@Param('mobile') mobile: string) {
        return this.telegramService.getSessionInfo(mobile);
    }

    @Post('session/terminate/:mobile')
    @ApiOperation({ summary: 'Terminate specific session' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { hash: { type: 'string' }, type: { type: 'string', enum: ['app', 'web'] }, exceptCurrent: { type: 'boolean' } } } })
    @ApiResponse({ type: Object })
    async terminateSession(@Param('mobile') mobile: string, @Body() data: { hash: string; type: 'app' | 'web'; exceptCurrent?: boolean }) {
        return this.telegramService.terminateSession(mobile, data);
    }

    @Get('monitoring/status')
    @ApiOperation({ summary: 'Get service health and connection status' })
    @ApiResponse({ type: ConnectionStatusDto })
    async getConnectionStatus() {
        return { status: await this.telegramService.getConnectionStatus() };
    }

    @Get('monitoring/calllog/:mobile')
    @ApiOperation({
        summary: 'Get all call logs grouped by chat',
        description: 'Returns all call logs as a Record<chatId, CallHistoryEntry[]>. Use chat/call-history for per-chat summary.'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Max calls to scan (default: 1000, max: 10000)' })
    @ApiResponse({ status: 200, description: 'Call logs grouped by chatId' })
    async getCallLogStats(
        @Param('mobile') mobile: string,
        @Query('limit') limit?: number,
    ) {
        if (limit !== undefined && (limit < 1 || limit > 10000)) {
            throw new BadRequestException('Limit must be between 1 and 10000.');
        }
        return this.telegramService.getCallLog(mobile, limit);
    }

    @Post('contacts/add-bulk/:mobile')
    @ApiOperation({ summary: 'Add multiple contacts in bulk' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: AddContactsDto })
    @ApiResponse({ type: Object })
    async addContactsBulk(@Param('mobile') mobile: string, @Body() contactsDto: AddContactsDto) {
        return this.telegramService.addContacts(mobile, contactsDto.phoneNumbers, contactsDto.prefix);
    }

    @Get('contacts/:mobile')
    @ApiOperation({ summary: 'Get all contacts' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getContacts(@Param('mobile') mobile: string) {
        return this.telegramService.getContacts(mobile);
    }

    @Post('media/send/:mobile')
    @ApiOperation({ 
        summary: 'Send media message',
        description: 'Send a photo or file to a chat. Maximum file size is 100MB. Supports images, videos, and documents.'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiBody({ type: SendMediaDto })
    @ApiResponse({ 
        status: 200, 
        description: 'Media sent successfully',
        type: Object 
    })
    @ApiResponse({ 
        status: 400, 
        description: 'Invalid request - file too large, invalid URL, or missing required fields' 
    })
    @ApiResponse({ 
        status: 500, 
        description: 'Failed to send media - check Telegram connection or file accessibility' 
    })
    async sendMedia(@Param('mobile') mobile: string, @Body() sendMediaDto: SendMediaDto) {
        // Validate file size before processing
        if (sendMediaDto.url) {
            try {
                const headResponse = await axios.head(sendMediaDto.url, { timeout: 10000 });
                // axios types headers as `string | number | boolean | string[] | AxiosHeaders`, so
                // passing the raw value to parseInt does not typecheck under a fresh dependency
                // install (CI) even though it passed against the older locally-resolved axios.
                // Normalise to a string first; a header that is absent or non-scalar becomes '0'.
                const rawContentLength = headResponse.headers['content-length'];
                const contentLength = parseInt(
                    typeof rawContentLength === 'string' || typeof rawContentLength === 'number'
                        ? String(rawContentLength)
                        : '0',
                    10,
                );
                const maxSize = 100 * 1024 * 1024; // 100MB
                
                if (contentLength > maxSize) {
                    const fileSizeMB = (contentLength / (1024 * 1024)).toFixed(2);
                    const maxSizeMB = (maxSize / (1024 * 1024)).toFixed(0);
                    throw new BadRequestException(
                        `File size (${fileSizeMB} MB) exceeds maximum allowed size of ${maxSizeMB} MB. Please use a smaller file.`
                    );
                }
            } catch (error) {
                if (error instanceof BadRequestException) {
                    throw error;
                }
                // Continue if HEAD request fails (some servers don't support it)
                // File size validation is optional - proceed with download
            }
        }
        
        try {
            const client = await connectionManager.getClient(mobile);
            if (sendMediaDto.type === MediaType.PHOTO) {
                return await client.sendPhotoChat(sendMediaDto.chatId, sendMediaDto.url, sendMediaDto.caption, sendMediaDto.filename);
            }
            return await client.sendFileChat(sendMediaDto.chatId, sendMediaDto.url, sendMediaDto.caption, sendMediaDto.filename);
        } catch (error) {
            // Re-throw BadRequestException as-is
            if (error instanceof BadRequestException) {
                throw error;
            }
            // For other errors, provide user-friendly message
            throw new BadRequestException(`Failed to send media: ${error.message || 'Unknown error'}`);
        }
    }

    @Get('media/download/:mobile')
    @ApiOperation({ 
        summary: 'Preview or download media from a message',
        description: 'Download or preview media from a Telegram message. Images and videos preview in browser, other files download. Supports HTTP Range requests for video streaming.'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiQuery({ 
        name: 'chatId', 
        required: true, 
        description: 'Chat ID or username. Use "me" for saved messages, channel username (e.g., "channelname"), or numeric ID'})
    @ApiQuery({ 
        name: 'messageId', 
        required: true, 
        description: 'Message ID containing the media (must be a positive number)',
        type: Number})
    @ApiResponse({ 
        status: 200,
        description: 'Media file (preview in browser for images/videos, download for other types)',
        content: {
            'image/*': { schema: { type: 'string', format: 'binary' } },
            'video/*': { schema: { type: 'string', format: 'binary' } },
            'application/*': { schema: { type: 'string', format: 'binary' } }
        }
    })
    @ApiResponse({ 
        status: 206,
        description: 'Partial content (when using Range header for video streaming)'
    })
    @ApiResponse({ 
        status: 304,
        description: 'Not modified (when using If-None-Match header for caching)'
    })
    @ApiResponse({ 
        status: 404, 
        description: 'Media not found - message ID does not exist or message has no media' 
    })
    @ApiResponse({ 
        status: 416,
        description: 'Range not satisfiable - invalid Range header'
    })
    async downloadMedia(
        @Param('mobile') mobile: string, 
        @Query('chatId') chatId: string, 
        @Query('messageId') messageId: unknown, 
        @Res() res: Response
    ) {
        const parsedMessageId = this.parseIntegerQuery(messageId, 'messageId', { required: true })!;
        
        // Validate chatId
        if (!chatId || chatId.trim().length === 0) {
            throw new BadRequestException('Chat ID is required and cannot be empty');
        }
        
        try {
            const fileInfo = await this.telegramService.getMediaFileDownloadInfo(mobile, parsedMessageId, chatId);
            const safeFilename = this.sanitizeFilename(fileInfo.filename);
            
            // Check If-None-Match header for 304 Not Modified
            if (res.req.headers['if-none-match'] === fileInfo.etag) {
                return res.status(304).end();
            }
            
            // Support HTTP Range requests for video streaming
            const range = res.req.headers.range;
            const ifRange = res.req.headers['if-range'];
            const chunkSize = 512 * 1024; // 512 KB (GramJS MAX_CHUNK_SIZE)
            const rangeRequested = Boolean(range && fileInfo.fileSize > 0 && (!ifRange || ifRange === fileInfo.etag));
            const parsedRange = rangeRequested ? this.parseRangeHeader(String(range), fileInfo.fileSize) : null;

            if (rangeRequested && !parsedRange) {
                return this.sendRangeNotSatisfiable(res, fileInfo.fileSize);
            }

            if (parsedRange) {
                const { start, end, length } = parsedRange;
                res.status(206); // Partial Content
                res.setHeader('Content-Range', `bytes ${start}-${end}/${fileInfo.fileSize}`);
                res.setHeader('Accept-Ranges', 'bytes');
                res.setHeader('Content-Length', length);
                res.setHeader('Content-Type', fileInfo.contentType);
                res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
                res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
                res.setHeader('ETag', fileInfo.etag);
                
                // Enable progressive video playback
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');

                // Align offset to Telegram's chunk boundary
                const alignedStart = Math.floor(start / chunkSize) * chunkSize;
                const skipBytes = start - alignedStart;
                const fetchLimit = length + skipBytes;
                let skipped = 0;
                let remaining = length;

                for await (const chunk of this.telegramService.streamMediaFile(
                    mobile,
                    fileInfo.fileLocation,
                    bigInt(alignedStart),
                    fetchLimit,
                    chunkSize,
                    fileInfo.fileSize || undefined,
                    fileInfo.dcId,
                )) {
                    if (res.destroyed) break;
                    let data = chunk as Buffer;
                    if (skipped < skipBytes) {
                        const toSkip = Math.min(skipBytes - skipped, data.length);
                        data = data.subarray(toSkip);
                        skipped += toSkip;
                    }
                    if (data.length > remaining) {
                        data = data.subarray(0, remaining);
                    }
                    if (data.length > 0) {
                        const canContinue = await this.writeResponseChunk(res, data);
                        if (!canContinue) return;
                        remaining -= data.length;
                    }
                    if (remaining <= 0) break;
                }
            } else {
                // Full file download
                res.setHeader('Content-Type', fileInfo.contentType);
                res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
                res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
                res.setHeader('ETag', fileInfo.etag);
                res.setHeader('Accept-Ranges', 'bytes');
                
                // Enable progressive video playback
                res.setHeader('X-Content-Type-Options', 'nosniff');
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Accept-Ranges');
                
                if (fileInfo.fileSize > 0) {
                    res.setHeader('Content-Length', fileInfo.fileSize);
                }

                for await (const chunk of this.telegramService.streamMediaFile(
                    mobile,
                    fileInfo.fileLocation,
                    bigInt(0),
                    fileInfo.fileSize > 0 ? fileInfo.fileSize : undefined,
                    chunkSize,
                    fileInfo.fileSize || undefined,
                    fileInfo.dcId,
                )) {
                    if (res.destroyed) break;
                    const canContinue = await this.writeResponseChunk(res, chunk as Buffer);
                    if (!canContinue) return;
                }
            }
            if (!res.destroyed) res.end();
        } catch (error) {
            if (res.headersSent) {
                console.error(`[Download] Stream failed messageId=${parsedMessageId} chatId=${chatId}:`, error.message || error, error.stack?.split('\n')[1]);
                if (!res.destroyed) res.destroy(error);
                return;
            }
            if (this.isNotFoundMediaError(error)) {
                console.warn(`[Download] Media unavailable messageId=${parsedMessageId} chatId=${chatId}:`, error.message || error);
                return res.status(404).send(error.message || 'File reference expired');
            }
            if (this.isUnsupportedMediaError(error)) {
                console.warn(`[Download] Unsupported media messageId=${parsedMessageId} chatId=${chatId}:`, error.message || error);
                return res.status(415).send(error.message || 'Unsupported media type');
            }
            console.error(`[Download] Error messageId=${parsedMessageId} chatId=${chatId}:`, error.message || error, error.stack?.split('\n')[1]);
            res.status(500).send(`Error downloading media: ${error.message || 'Unknown error'}`);
        }
    }

    @Get('media/thumbnail/:mobile')
    @ApiOperation({ 
        summary: 'Get thumbnail for a media message',
        description: 'Get thumbnail image for a Telegram message containing media (photo or video). Returns JPEG image. Supports caching with ETag headers.'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiQuery({ 
        name: 'chatId', 
        required: true, 
        description: 'Chat ID or username. Use "me" for saved messages, channel username (e.g., "channelname"), or numeric ID'})
    @ApiQuery({
        name: 'messageId',
        required: true,
        description: 'Message ID containing the media (must be a positive number)',
        type: Number})
    @ApiQuery({
        name: 'quality',
        required: false,
        description: 'Thumbnail quality: low (smallest, fast) or high (medium size)',
        enum: ['low', 'high'] })
    @ApiResponse({
        status: 200,
        description: 'Thumbnail image (JPEG format)',
        content: {
            'image/jpeg': { schema: { type: 'string', format: 'binary' } }
        }
    })
    @ApiResponse({
        status: 304,
        description: 'Not modified (when using If-None-Match header for caching)'
    })
    @ApiResponse({
        status: 404,
        description: 'Thumbnail not found - message ID does not exist, message has no media, or thumbnail is not available'
    })
    @ApiResponse({
        status: 500,
        description: 'Error getting thumbnail'
    })
    async getThumbnail(
        @Param('mobile') mobile: string,
        @Query('chatId') chatId: string,
        @Query('messageId') messageId: unknown,
        @Query('quality') quality: string,
        @Res() res: Response
    ) {
        const parsedMessageId = this.parseIntegerQuery(messageId, 'messageId', { required: true })!;

        // Validate chatId
        if (!chatId || chatId.trim().length === 0) {
            throw new BadRequestException('Chat ID is required and cannot be empty');
        }

        const q: 'low' | 'high' = quality === 'high' ? 'high' : 'low';

        try {
            const thumbnail = await this.telegramService.getThumbnail(mobile, parsedMessageId, chatId, q);

            // Check If-None-Match header for 304 Not Modified
            if (res.req.headers['if-none-match'] === thumbnail.etag) {
                return res.status(304).end();
            }

            // Set response headers
            res.setHeader('Content-Type', thumbnail.contentType);
            res.setHeader('Content-Disposition', `inline; filename="${this.sanitizeFilename(thumbnail.filename)}"`);
            res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
            res.setHeader('ETag', thumbnail.etag);
            res.setHeader('Content-Length', thumbnail.buffer.length);

            return res.send(thumbnail.buffer);
        } catch (error) {
            if (this.isUnavailableThumbnailError(error)) {
                return res.status(404).send(error.message || 'Thumbnail not available');
            }
            if (!res.headersSent) {
                res.status(500).send('Error getting thumbnail');
            }
        }
    }

    @Post('media/album/:mobile')
    @ApiOperation({ 
        summary: 'Send media album (multiple photos/videos)',
        description: 'Send multiple media files as an album. If some items fail, the operation continues and returns a summary of successful and failed items.'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiBody({ type: SendMediaAlbumDto })
    @ApiResponse({ 
        status: 200,
        description: 'Album sent with summary of results',
        schema: {
            type: 'object',
            properties: {
                success: { type: 'number', description: 'Number of successfully sent items' },
                failed: { type: 'number', description: 'Number of failed items' },
                errors: { 
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            index: { type: 'number', description: 'Index of failed item' },
                            error: { type: 'string', description: 'Error message' }
                        }
                    },
                    description: 'Details of failed items (only present if failed > 0)'
                }
            }
        }
    })
    @ApiResponse({ 
        status: 400, 
        description: 'Invalid request - empty album, invalid URLs, or file size exceeds limit' 
    })
    @ApiResponse({ 
        status: 500, 
        description: 'Failed to send album - all items failed or Telegram connection error' 
    })
    async sendMediaAlbum(@Param('mobile') mobile: string, @Body() albumDto: MediaAlbumOptions) {
        // Validate album has items
        if (!albumDto.media || albumDto.media.length === 0) {
            throw new BadRequestException('Album must contain at least one media item');
        }
        
        // Validate max album size (Telegram limit is 10 items)
        if (albumDto.media.length > 10) {
            throw new BadRequestException(`Album cannot contain more than 10 items. You provided ${albumDto.media.length} items.`);
        }
        
        return this.telegramService.sendMediaAlbum(mobile, albumDto);
    }

    @Get('media/metadata/:mobile')
    @ApiOperation({ 
        summary: 'Get media metadata from a chat',
        description: 'Retrieve metadata for media messages in a chat. Supports filtering by type, date range, and message ID range. Use maxId for pagination (get messages with ID less than maxId).'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiQuery({ 
        name: 'chatId', 
        required: true,
        description: 'Chat ID or username. Use "me" for saved messages, channel username, or numeric ID'})
    @ApiQuery({ 
        name: 'types', 
        enum: ['photo', 'video', 'document', 'voice', 'all'], 
        required: false, 
        isArray: true,
        description: 'Filter by media types. Use "all" to get all types grouped by type. If not specified, returns all media types.'})
    @ApiQuery({ 
        name: 'startDate', 
        required: false,
        description: 'Start date for filtering (ISO 8601 format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss)'})
    @ApiQuery({ 
        name: 'endDate', 
        required: false,
        description: 'End date for filtering (ISO 8601 format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss)'})
    @ApiQuery({ 
        name: 'limit', 
        description: 'Maximum number of messages to fetch (default: 50, max: 200)', 
        required: false, 
        type: Number})
    @ApiQuery({ 
        name: 'maxId', 
        required: false, 
        type: Number,
        description: 'Maximum message ID to include (use for pagination - get messages with ID less than this. Use nextMaxId from previous response for next page)'})
    @ApiQuery({ 
        name: 'minId', 
        required: false, 
        type: Number,
        description: 'Minimum message ID to include'})
    @ApiResponse({ 
        status: 200,
        description: 'Media metadata retrieved successfully',
        type: Object
    })
    @ApiResponse({ 
        status: 400,
        description: 'Invalid request - invalid date format, chat ID, or limit value'
    })
    async getMediaMetadata(
        @Param('mobile') mobile: string,
        @Query('chatId') chatId: string,
        @Query('types', new ParseArrayPipe({ items: String, separator: ',', optional: true })) types?: string | string[],
        @Query('startDate') startDate?: string,
        @Query('endDate') endDate?: string,
        @Query('limit') limit?: unknown,
        @Query('maxId') maxId?: unknown,
        @Query('minId') minId?: unknown
    ) {
        // Validate chatId
        if (!chatId || chatId.trim().length === 0) {
            throw new BadRequestException('Chat ID is required and cannot be empty');
        }
        
        const parsedLimit = this.parseIntegerQuery(limit, 'limit', { required: false, max: MEDIA_HTTP_MAX_LIMIT });
        const parsedMaxId = this.parseIntegerQuery(maxId, 'maxId', { required: false });
        const parsedMinId = this.parseIntegerQuery(minId, 'minId', { required: false });
        
        // Parse types array - handle both string and array formats
        let parsedTypes: string[] | undefined;
        if (types) {
            const typesArray = Array.isArray(types) ? types : [types];
            const validTypes = ['photo', 'video', 'document', 'voice', 'audio', 'gif', 'roundVideo', 'sticker', 'all'];
            parsedTypes = typesArray
                .map(t => validTypes.find(validType => validType.toLowerCase() === String(t).trim().toLowerCase()))
                .filter((t): t is string => Boolean(t));
            
            if (parsedTypes.length === 0) {
                throw new BadRequestException(`Invalid types. Must be one or more of: ${validTypes.join(', ')}`);
            }
        }
        
        // Validate date formats
        let parsedStartDate: Date | undefined;
        let parsedEndDate: Date | undefined;
        
        if (startDate && startDate.trim()) {
            parsedStartDate = new Date(startDate);
            if (isNaN(parsedStartDate.getTime())) {
                throw new BadRequestException(`Invalid startDate format. Use ISO 8601 format (e.g., "2024-01-01" or "2024-01-01T10:00:00")`);
            }
        }
        
        if (endDate && endDate.trim()) {
            parsedEndDate = new Date(endDate);
            if (isNaN(parsedEndDate.getTime())) {
                throw new BadRequestException(`Invalid endDate format. Use ISO 8601 format (e.g., "2024-12-31" or "2024-12-31T23:59:59")`);
            }
        }
        
        // Validate date range
        if (parsedStartDate && parsedEndDate && parsedStartDate > parsedEndDate) {
            throw new BadRequestException('startDate must be before or equal to endDate');
        }
        
        return this.telegramService.getMediaMetadata(mobile, {
            chatId,
            types: parsedTypes,
            startDate: parsedStartDate,
            endDate: parsedEndDate,
            limit: parsedLimit,
            maxId: parsedMaxId,
            minId: parsedMinId
        });
    }

    @Get('media/filter/:mobile')
    @ApiOperation({ 
        summary: 'Get filtered media messages from a chat',
        description: 'Get filtered list of media messages with detailed metadata. Returns thumbnail URLs by default; inline base64 thumbnails are opt-in and capped. Use maxId for pagination (get messages with ID less than maxId).'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiQuery({ 
        name: 'chatId', 
        required: true, 
        description: 'Chat ID or username. Use "me" for saved messages, channel username, or numeric ID'})
    @ApiQuery({ 
        name: 'types', 
        required: false, 
        enum: ['photo', 'video', 'document', 'voice', 'all'], 
        isArray: true,
        description: 'Filter by media types. Use "all" to get all types grouped by type. If not specified, returns all media types.'})
    @ApiQuery({ 
        name: 'startDate', 
        required: false, 
        description: 'Filter media after this date (ISO 8601 format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss)'})
    @ApiQuery({ 
        name: 'endDate', 
        required: false, 
        description: 'Filter media before this date (ISO 8601 format: YYYY-MM-DD or YYYY-MM-DDTHH:mm:ss)'})
    @ApiQuery({ 
        name: 'limit', 
        required: false, 
        type: Number, 
        description: 'Maximum number of media items to fetch (default: 50, max: 200)'})
    @ApiQuery({ 
        name: 'maxId', 
        required: false, 
        type: Number, 
        description: 'Maximum message ID to include (use for pagination - get messages with ID less than this. Use nextMaxId from previous response for next page)'})
    @ApiQuery({ 
        name: 'minId', 
        required: false, 
        type: Number, 
        description: 'Minimum message ID to include'})
    @ApiQuery({
        name: 'thumbnailMode',
        required: false,
        enum: ['url', 'base64', 'none'],
        description: 'Thumbnail response mode. url is default and avoids inline media memory growth; base64 is capped by inlineThumbnailLimit.'})
    @ApiQuery({
        name: 'inlineThumbnailLimit',
        required: false,
        type: Number,
        description: 'Maximum number of inline base64 thumbnails when thumbnailMode=base64 (default: 25, max: 50)'})
    @ApiQuery({
        name: 'includeThumbnails',
        required: false,
        type: Boolean,
        description: 'Compatibility flag. false maps thumbnailMode to none; true maps unset thumbnailMode to url.'})
    @ApiResponse({ 
        status: 200,
        description: 'Paginated media response with standardized format',
        type: Object
    })
    @ApiResponse({ 
        status: 400,
        description: 'Invalid request - invalid date format, chat ID, or limit value' 
    })
    async getFilteredMedia(
        @Param('mobile') mobile: string,
        @Query('chatId') chatId: string,
        @Query('types', new ParseArrayPipe({ items: String, separator: ',', optional: true })) types?: string | string[],
        @Query('startDate') startDate?: string,
        @Query('endDate') endDate?: string,
        @Query('limit') limit?: unknown,
        @Query('maxId') maxId?: unknown,
        @Query('minId') minId?: unknown,
        @Query('thumbnailMode') thumbnailMode?: unknown,
        @Query('inlineThumbnailLimit') inlineThumbnailLimit?: unknown,
        @Query('includeThumbnails') includeThumbnails?: unknown,
        @Query('apiKey') apiKey?: string,
        @Req() req?: Request
    ) {
        // Validate chatId
        if (!chatId || chatId.trim().length === 0) {
            throw new BadRequestException('Chat ID is required and cannot be empty');
        }
        
        const parsedLimit = this.parseIntegerQuery(limit, 'limit', { required: false, max: MEDIA_HTTP_MAX_LIMIT });
        const parsedMaxId = this.parseIntegerQuery(maxId, 'maxId', { required: false });
        const parsedMinId = this.parseIntegerQuery(minId, 'minId', { required: false });
        const parsedInlineThumbnailLimit = this.parseIntegerQuery(inlineThumbnailLimit, 'inlineThumbnailLimit', {
            required: false,
            min: 0,
            max: INLINE_THUMBNAIL_HTTP_MAX_LIMIT,
        });
        const parsedIncludeThumbnails = this.parseBooleanQuery(includeThumbnails, 'includeThumbnails');
        let parsedThumbnailMode = this.parseThumbnailMode(thumbnailMode);
        if (parsedIncludeThumbnails === false) {
            parsedThumbnailMode = 'none';
        }
        
        // Parse types array - handle both string and array formats
        let parsedTypes: string[] | undefined;
        if (types) {
            const typesArray = Array.isArray(types) ? types : [types];
            const validTypes = ['photo', 'video', 'document', 'voice', 'audio', 'gif', 'roundVideo', 'sticker', 'all'];
            parsedTypes = typesArray
                .map(t => validTypes.find(validType => validType.toLowerCase() === String(t).trim().toLowerCase()))
                .filter((t): t is string => Boolean(t));
            
            if (parsedTypes.length === 0) {
                throw new BadRequestException(`Invalid types. Must be one or more of: ${validTypes.join(', ')}`);
            }
        }
        
        // Validate date formats
        let parsedStartDate: Date | undefined;
        let parsedEndDate: Date | undefined;
        
        if (startDate && startDate.trim()) {
            parsedStartDate = new Date(startDate);
            if (isNaN(parsedStartDate.getTime())) {
                throw new BadRequestException(`Invalid startDate format. Use ISO 8601 format (e.g., "2024-01-01" or "2024-01-01T10:00:00")`);
            }
        }
        
        if (endDate && endDate.trim()) {
            parsedEndDate = new Date(endDate);
            if (isNaN(parsedEndDate.getTime())) {
                throw new BadRequestException(`Invalid endDate format. Use ISO 8601 format (e.g., "2024-12-31" or "2024-12-31T23:59:59")`);
            }
        }
        
        // Validate date range
        if (parsedStartDate && parsedEndDate && parsedStartDate > parsedEndDate) {
            throw new BadRequestException('startDate must be before or equal to endDate');
        }
        
        return this.telegramService.getFilteredMedia(mobile, {
            chatId,
            types: parsedTypes,
            startDate: parsedStartDate,
            endDate: parsedEndDate,
            limit: parsedLimit,
            maxId: parsedMaxId,
            minId: parsedMinId,
            thumbnailMode: parsedThumbnailMode,
            inlineThumbnailLimit: parsedInlineThumbnailLimit,
            thumbnailApiKey: req ? this.getRequestApiKey(req, typeof apiKey === 'string' ? apiKey : undefined) : undefined,
            thumbnailBaseUrl: req ? this.getRequestBaseUrl(req) : undefined,
        });
    }

    @Get('group/members/:mobile')
    @ApiOperation({ summary: 'Get group members with pagination' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'groupId', description: 'Group ID', required: true })
    @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Offset for pagination (use nextOffset from previous response)' })
    @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Number of members per page (default: 200)' })
    @ApiResponse({ type: Object })
    async getGroupMembers(@Param('mobile') mobile: string, @Query('groupId') groupId: string, @Query('offset') offset?: number, @Query('limit') limit?: number) {
        return this.telegramService.getGrpMembers(mobile, groupId, offset, limit);
    }

    @Post('chat/block/:mobile')
    @ApiOperation({ summary: 'Block a chat/user' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', description: 'Chat/User ID to block', required: true })
    @ApiResponse({ type: Object })
    async blockChat(@Param('mobile') mobile: string, @Query('chatId') chatId: string) {
        return this.telegramService.blockUser(mobile, chatId);
    }

    @Delete('chat/:mobile')
    @ApiOperation({ summary: 'Delete or clear a chat history for a user' })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the user whose chat should be deleted', required: true })
    @ApiQuery({ name: 'peer', description: 'Username or Peer ID of the chat to delete', required: true })
    @ApiQuery({ name: 'maxId', required: false, description: 'Delete messages with ID ≤ maxId' })
    @ApiQuery({ name: 'justClear', required: false, description: 'Only clear history for this user', type: Boolean })
    @ApiQuery({ name: 'revoke', required: false, description: 'Delete for everyone if possible', type: Boolean })
    @ApiQuery({ name: 'minDate', required: false, description: 'Minimum date (UNIX timestamp)' })
    @ApiQuery({ name: 'maxDate', required: false, description: 'Maximum date (UNIX timestamp)' })
    @ApiResponse({ type: Object })
    async deleteChatHistory(@Param('mobile') mobile: string, @Query() deleteHistoryDto: DeleteHistoryDto) {
        return this.telegramService.deleteChat(mobile, deleteHistoryDto);
    }

    @Get('messages/inline/:mobile')
    @ApiOperation({ summary: 'Send message with inline button' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', required: true })
    @ApiQuery({ name: 'message', required: true })
    @ApiQuery({ name: 'url', required: true })
    @ApiResponse({ type: Object })
    async sendMessageWithInlineButton(@Param('mobile') mobile: string, @Query('chatId') chatId: string, @Query('message') message: string, @Query('url') url: string) {
        return this.telegramService.sendInlineMessage(mobile, chatId, message, url);
    }
    

    @Get('dialogs/:mobile')
    @ApiOperation({
        summary: 'Get dialogs (paginated dialog list)',
        description: 'Paginated dialog list with optional filters. Use nextOffsetDate from response as offsetDate for next page (time-based cursor). Single endpoint for dialog list.' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page (default 100)' })
    @ApiQuery({ name: 'offsetDate', required: false, type: Number, description: 'Cursor: Unix seconds from previous nextOffsetDate' })
    @ApiQuery({ name: 'folderId', required: false, type: Number, enum: [0, 1], description: '0 = main, 1 = archived (overrides archived)' })
    @ApiQuery({ name: 'archived', required: false, type: Boolean, description: 'Include archived folder (folder=1)' })
    @ApiQuery({ name: 'peerType', required: false, enum: ['all', 'user', 'group', 'channel'], description: 'Filter by type' })
    @ApiQuery({ name: 'ignorePinned', required: false, type: Boolean, description: 'Exclude pinned dialogs' })
    @ApiQuery({ name: 'includePhotos', required: false, type: Boolean, description: 'Include base64 chat photos (default: false)' })
    @ApiResponse({
        status: 200,
        schema: {
            type: 'object',
            properties: {
                items: { type: 'array', description: 'Chat list (id, title, username, type, unreadCount, lastMessage, etc.)' },
                hasMore: { type: 'boolean' },
                nextOffsetDate: { type: 'number', description: 'Use as offsetDate for next page (Unix s)' } } } })
    async getDialogs(
        @Param('mobile') mobile: string,
        @Query('limit') limit?: number,
        @Query('offsetDate') offsetDate?: number,
        @Query('folderId') folderId?: number,
        @Query('archived') archived?: boolean,
        @Query('peerType') peerType?: string,
        @Query('ignorePinned') ignorePinned?: boolean,
        @Query('includePhotos') includePhotos?: boolean,
    ) {
        return this.telegramService.getDialogs(mobile, {
            limit,
            offsetDate,
            folderId,
            archived: archived === true || String(archived) === 'true',
            peerType: peerType as 'all' | 'user' | 'group' | 'channel' | undefined,
            ignorePinned: ignorePinned === true || String(ignorePinned) === 'true',
            includePhotos: includePhotos !== undefined ? (includePhotos === true || String(includePhotos) === 'true') : undefined,
        });
    }

    @Get('last-active/:mobile')
    @ApiOperation({ summary: 'Get last active time' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getLastActiveTime(@Param('mobile') mobile: string) {
        return this.telegramService.getLastActiveTime(mobile);
    }

    @Post('group/create/:mobile')
    @ApiOperation({ summary: 'Create a new group with advanced options' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: createGroupDto })
    @ApiResponse({ type: Object })
    async createGroupWithOptions(@Param('mobile') mobile: string, @Body() options: createGroupDto) {
        return this.telegramService.createGroupWithOptions(mobile, options);
    }

    @Post('group/settings/:mobile')
    @ApiOperation({ summary: 'Update group settings' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: GroupSettingsDto })
    @ApiResponse({ type: Object })
    async updateGroupSettings(@Param('mobile') mobile: string, @Body() settings: GroupSettingsDto) {
        return this.telegramService.updateGroupSettings(mobile, settings);
    }

    @Post('group/members/:mobile')
    @ApiOperation({ summary: 'Add members to a group' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: GroupMemberOperationDto })
    @ApiResponse({ type: Object })
    async addGroupMembers(@Body() memberOp: GroupMemberOperationDto, @Param('mobile') mobile: string) {
        return this.telegramService.addGroupMembers(mobile, memberOp.groupId, memberOp.members);
    }

    @Delete('group/members/:mobile')
    @ApiOperation({ summary: 'Remove members from a group' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: GroupMemberOperationDto })
    @ApiResponse({ type: Object })
    async removeGroupMembers(@Body() memberOp: GroupMemberOperationDto, @Param('mobile') mobile: string) {
        return this.telegramService.removeGroupMembers(mobile, memberOp.groupId, memberOp.members);
    }

    @Post('group/admin/:mobile')
    @ApiOperation({ summary: 'Promote or demote group admins' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: AdminOperationDto })
    @ApiResponse({ type: Object })
    async handleAdminOperation(@Body() adminOp: AdminOperationDto, @Param('mobile') mobile: string) {
        if (adminOp.isPromote) {
            return this.telegramService.promoteToAdmin(mobile, adminOp.groupId, adminOp.userId, adminOp.permissions, adminOp.rank);
        } else {
            return this.telegramService.demoteAdmin(mobile, adminOp.groupId, adminOp.userId);
        }
    }

    @Post('chat/cleanup/:mobile')
    @ApiOperation({ summary: 'Clean up chat history' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: ChatCleanupDto })
    @ApiResponse({ type: Object })
    async cleanupChat(@Param('mobile') mobile: string, @Body() cleanup: ChatCleanupDto) {
        return this.telegramService.cleanupChat(mobile, {
            chatId: cleanup.chatId,
            beforeDate: cleanup.beforeDate ? new Date(cleanup.beforeDate) : undefined,
            onlyMedia: cleanup.onlyMedia,
            excludePinned: cleanup.excludePinned
        });
    }

    @Get('chat/media-counts/:mobile')
    @ApiOperation({ summary: 'Get detailed media counts for a chat' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', description: 'Chat ID or username', required: true })
    @ApiResponse({
        status: 200,
        description: 'Media counts retrieved successfully',
        schema: {
            type: 'object',
            properties: {
                totalMessages: { type: 'number' },
                photo: { type: 'number' },
                video: { type: 'number' },
                roundVideo: { type: 'number', description: 'Video notes (round videos)' },
                document: { type: 'number' },
                voice: { type: 'number' },
                gif: { type: 'number' },
                audio: { type: 'number', description: 'Music files' },
                link: { type: 'number', description: 'Shared URLs' },
                totalMedia: { type: 'number', description: 'Total media count (excludes links)' } }
        }
    })
    async getChatMediaCounts(
        @Param('mobile') mobile: string,
        @Query('chatId') chatId: string,
    ) {
        if (!chatId || chatId.trim().length === 0) {
            throw new BadRequestException('chatId is required and cannot be empty');
        }
        return this.telegramService.getChatMediaCounts(mobile, chatId);
    }

    @Get('chat/call-history/:mobile')
    @ApiOperation({ summary: 'Get call history with a specific chat' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', description: 'Chat ID or username', required: true })
    @ApiQuery({ name: 'limit', description: 'Maximum number of calls to return (1-500, default 100)', required: false, type: Number })
    @ApiQuery({ name: 'includeCalls', description: 'Include individual call entries in response (default: false)', required: false, type: Boolean })
    @ApiResponse({
        status: 200,
        description: 'Call history retrieved successfully',
        schema: {
            type: 'object',
            properties: {
                totalCalls: { type: 'number' },
                incoming: { type: 'number' },
                outgoing: { type: 'number' },
                missed: { type: 'number' },
                videoCalls: { type: 'number' },
                audioCalls: { type: 'number' },
                totalDuration: { type: 'number', description: 'Total duration in seconds' },
                averageDuration: { type: 'number', description: 'Average duration in seconds' },
                longestCall: { type: 'number', description: 'Longest call duration in seconds' },
                lastCallDate: { type: 'string', nullable: true, description: 'ISO 8601 date of most recent call' },
                calls: {
                    type: 'array',
                    description: 'Only present when includeCalls=true',
                    items: {
                        type: 'object',
                        properties: {
                            messageId: { type: 'number' },
                            date: { type: 'string', description: 'ISO 8601 date' },
                            durationSeconds: { type: 'number' },
                            video: { type: 'boolean' },
                            outgoing: { type: 'boolean' },
                            reason: { type: 'string', enum: ['missed', 'busy', 'hangup', 'disconnect', 'unknown'] } }
                    }
                }
            }
        }
    })
    async getChatCallHistory(
        @Param('mobile') mobile: string,
        @Query('chatId') chatId: string,
        @Query('limit') limit?: number,
        @Query('includeCalls') includeCalls?: string,
    ) {
        if (!chatId || chatId.trim().length === 0) {
            throw new BadRequestException('chatId is required and cannot be empty');
        }
        if (limit !== undefined && (limit < 1 || limit > 500)) {
            throw new BadRequestException('Limit must be between 1 and 500');
        }
        const includeCallsBool = includeCalls === 'true' || includeCalls === '1';
        return this.telegramService.getChatCallHistory(mobile, chatId, limit, includeCallsBool);
    }

    @Get('chat/statistics/:mobile')
    @ApiOperation({ summary: 'Get chat statistics' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', description: 'Chat ID', required: true })
    @ApiQuery({ name: 'period', enum: ['day', 'week', 'month'], description: 'Statistics period', required: false })
    async getChatStatistics(@Param('mobile') mobile: string, @Query('chatId') chatId: string, @Query('period') period: 'day' | 'week' | 'month' = 'week'): Promise<ChatStatistics> {
        return this.telegramService.getChatStatistics(mobile, chatId, period);
    }

    @Post('messages/schedule/:mobile')
    @ApiOperation({ summary: 'Schedule a message' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: ScheduleMessageDto })
    @ApiResponse({ type: Object })
    async scheduleMessage(@Param('mobile') mobile: string, @Body() schedule: ScheduleMessageDto) {
        return this.telegramService.scheduleMessage(mobile, {
            chatId: schedule.chatId,
            message: schedule.message,
            scheduledTime: new Date(schedule.scheduledTime),
            replyTo: schedule.replyTo,
            silent: schedule.silent
        });
    }

    @Get('messages/scheduled/:mobile')
    @ApiOperation({ summary: 'Get scheduled messages' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', description: 'Chat ID', required: true })
    @ApiResponse({ type: Object })
    async getScheduledMessages(@Param('mobile') mobile: string, @Query('chatId') chatId: string) {
        return this.telegramService.getScheduledMessages(mobile, chatId);
    }

    @Post('media/voice/:mobile')
    @ApiOperation({ 
        summary: 'Send voice message',
        description: 'Send a voice message (audio file) to a chat. Maximum file size is 100MB. Duration is optional but recommended for better playback.'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number of the Telegram account', required: true})
    @ApiBody({ 
        schema: { 
            type: 'object', 
            properties: { 
                chatId: { type: 'string', description: 'Chat ID or username'},
                url: { type: 'string', description: 'URL of the voice file (must be accessible)'},
                duration: { type: 'number', description: 'Duration in seconds (optional but recommended)'},
                caption: { type: 'string', description: 'Optional caption for the voice message' }
            },
            required: ['chatId', 'url']
        } 
    })
    @ApiResponse({ 
        status: 200,
        description: 'Voice message sent successfully',
        type: Object 
    })
    @ApiResponse({ 
        status: 400, 
        description: 'Invalid request - missing chatId/url, file too large, or invalid URL' 
    })
    async sendVoiceMessage(@Param('mobile') mobile: string, @Body() voice: { chatId: string; url: string; duration?: number; caption?: string }) {
        // Validate required fields
        if (!voice.chatId || voice.chatId.trim().length === 0) {
            throw new BadRequestException('Chat ID is required and cannot be empty');
        }
        
        if (!voice.url || voice.url.trim().length === 0) {
            throw new BadRequestException('URL is required and cannot be empty');
        }
        
        // Validate URL format
        try {
            new URL(voice.url);
        } catch {
            throw new BadRequestException('Invalid URL format. Please provide a valid HTTP/HTTPS URL.');
        }
        
        // Validate duration if provided
        if (voice.duration !== undefined && (voice.duration < 0 || !Number.isInteger(voice.duration))) {
            throw new BadRequestException('Duration must be a non-negative integer (in seconds)');
        }
        
        return this.telegramService.sendVoiceMessage(mobile, voice);
    }

    @Post('media/view-once/:mobile')
    @ApiOperation({ summary: 'Send a view once (disappearing) media message' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiConsumes('multipart/form-data', 'application/json')
    @ApiBody({
        schema: {
            type: 'object',
            properties: {
                chatId: { type: 'string', description: 'Chat ID to send the media to' },
                sourceType: { type: 'string', enum: ['path', 'base64', 'binary'], description: 'Source type of media' },
                path: { type: 'string', description: 'path of the media file (when sourceType is Path)' },
                base64Data: { type: 'string', description: 'Base64 data (when sourceType is base64)' },
                binaryData: { type: 'string', format: 'binary', description: 'Binary file (when sourceType is binary)' },
                caption: { type: 'string', description: 'Optional caption for the media' },
                filename: { type: 'string', description: 'Optional filename for the media' }
            },
            required: ['chatId', 'sourceType']
        }
    })
    @UseInterceptors(FileInterceptor('binaryData', { storage: multer.memoryStorage() }))
    @ApiResponse({ type: Object })
    async sendViewOnceMedia(@Param('mobile') mobile: string, @UploadedFile() file: Express.Multer.File, @Body() viewOnceDto: ViewOnceMediaDto) {
        if (viewOnceDto.sourceType === MediaSourceType.BINARY && file) {
            return this.telegramService.sendViewOnceMedia(mobile, {
                chatId: viewOnceDto.chatId,
                sourceType: viewOnceDto.sourceType,
                binaryData: file.buffer,
                caption: viewOnceDto.caption,
                filename: viewOnceDto.filename || file.originalname
            });
        }
        return this.telegramService.sendViewOnceMedia(mobile, {
            chatId: viewOnceDto.chatId,
            sourceType: viewOnceDto.sourceType,
            path: viewOnceDto.path,
            base64Data: viewOnceDto.base64Data,
            caption: viewOnceDto.caption,
            filename: viewOnceDto.filename
        });
    }

    @Get('chat/history/:mobile')
    @ApiOperation({ summary: 'Get chat history with metadata' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'chatId', required: true })
    @ApiQuery({ name: 'offset', required: false, type: Number, description: 'Message id to anchor on. Returns messages OLDER than this id. 0/omitted starts from the newest message.' })
    @ApiQuery({ name: 'limit', required: false, type: Number })
    @ApiQuery({ name: 'addOffset', required: false, type: Number, description: 'Window shift relative to `offset`. 0 (default) returns older messages. A NEGATIVE value returns messages NEWER than `offset` — used to load context above a search hit so a message can be shown with history on both sides.' })
    @ApiResponse({ type: Object })
    async getChatHistory(@Param('mobile') mobile: string, @Query('chatId') chatId: string, @Query('offset') offset?: number, @Query('limit') limit?: number, @Query('addOffset') addOffset?: number) {
        // Bare @Query() params arrive as STRINGS — the global ValidationPipe's implicit conversion
        // applies to DTO classes, not to untyped @Query() args. Passing '-50' straight through would
        // reach GramJS as a string and produce a malformed TL int, so coerce explicitly here.
        // `addOffset` must keep its sign: negative is the "load newer messages" direction.
        const toInt = (v: unknown): number | undefined => {
            if (v === undefined || v === null || v === '') return undefined;
            const n = Number(v);
            return Number.isFinite(n) ? Math.trunc(n) : undefined;
        };
        return this.telegramService.getMessagesNew(mobile, chatId, toInt(offset) ?? 0, toInt(limit) ?? 20, toInt(addOffset) ?? 0);
    }

    @Post('group/admin/promote/:mobile')
    @ApiOperation({ summary: 'Promote members to admin' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: AdminOperationDto })
    @ApiResponse({ type: Object })
    async promoteToAdmin(@Param('mobile') mobile: string, @Body() adminOp: AdminOperationDto) {
        return this.telegramService.promoteToAdmin(mobile, adminOp.groupId, adminOp.userId, adminOp.permissions, adminOp.rank);
    }

    @Post('group/admin/demote/:mobile')
    @ApiOperation({ summary: 'Demote admin to regular member' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: GroupMemberOperationDto })
    @ApiResponse({ type: Object })
    async demoteAdmin(@Param('mobile') mobile: string, @Body() memberOp: GroupMemberOperationDto) {
        return this.telegramService.demoteAdmin(mobile, memberOp.groupId, memberOp.members[0]);
    }

    @Post('group/unblock/:mobile')
    @ApiOperation({ summary: 'Unblock a user in a group' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { groupId: { type: 'string' }, userId: { type: 'string' } } } })
    @ApiResponse({ type: Object })
    async unblockGroupUser(@Param('mobile') mobile: string, @Body() data: { groupId: string; userId: string }) {
        return this.telegramService.unblockGroupUser(mobile, data.groupId, data.userId);
    }

    @Get('group/admins/:mobile')
    @ApiOperation({ summary: 'Get list of group admins' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'groupId', description: 'Group ID', required: true })
    @ApiResponse({ type: Object })
    async getGroupAdmins(@Param('mobile') mobile: string, @Query('groupId') groupId: string) {
        return this.telegramService.getGroupAdmins(mobile, groupId);
    }

    @Get('group/banned/:mobile')
    @ApiOperation({ summary: 'Get list of banned users in a group' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'groupId', description: 'Group ID', required: true })
    @ApiResponse({ type: Object })
    async getGroupBannedUsers(@Param('mobile') mobile: string, @Query('groupId') groupId: string) {
        return this.telegramService.getGroupBannedUsers(mobile, groupId);
    }

    @Post('contacts/export/:mobile')
    @ApiOperation({ summary: 'Export contacts in vCard or CSV format' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: ContactExportImportDto })
    @ApiResponse({ type: Object })
    async exportContacts(@Param('mobile') mobile: string, @Body() exportDto: ContactExportImportDto, @Res() res: Response) {
        const data = await this.telegramService.exportContacts(mobile, exportDto.format, exportDto.includeBlocked);
        const filename = `contacts_${mobile}_${new Date().toISOString()}.${exportDto.format}`;
        res.setHeader('Content-Type', exportDto.format === 'vcard' ? 'text/vcard' : 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(data);
    }

    @Post('contacts/import/:mobile')
    @ApiOperation({ summary: 'Import contacts from a list' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'array', items: { type: 'object', properties: { firstName: { type: 'string' }, lastName: { type: 'string' }, phone: { type: 'string' } } } } })
    @ApiResponse({ type: Object })
    async importContacts(@Param('mobile') mobile: string, @Body() contacts: { firstName: string; lastName?: string; phone: string }[]) {
        return this.telegramService.importContacts(mobile, contacts);
    }

    @Post('contacts/block/:mobile')
    @ApiOperation({ summary: 'Manage blocked contacts' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: ContactBlockListDto })
    @ApiResponse({ type: Object })
    async manageBlockList(@Param('mobile') mobile: string, @Body() blockList: ContactBlockListDto) {
        return this.telegramService.manageBlockList(mobile, blockList.userIds, blockList.block);
    }

    @Get('contacts/statistics/:mobile')
    @ApiOperation({ summary: 'Get contact activity statistics' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getContactStatistics(@Param('mobile') mobile: string) {
        return this.telegramService.getContactStatistics(mobile);
    }

    @Post('folders/create/:mobile')
    @ApiOperation({ summary: 'Create a new chat folder' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: CreateChatFolderDto })
    @ApiResponse({ type: Object })
    async createChatFolder(@Param('mobile') mobile: string, @Body() folder: CreateChatFolderDto) {
        return this.telegramService.createChatFolder(mobile, folder);
    }

    @Get('folders/:mobile')
    @ApiOperation({ summary: 'Get all chat folders' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiResponse({ type: Object })
    async getChatFolders(@Param('mobile') mobile: string) {
        return this.telegramService.getChatFolders(mobile);
    }

    @Put('messages/:mobile')
    @ApiOperation({ summary: 'Edit message' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { chatId: { type: 'string' }, messageId: { type: 'number' }, text: { type: 'string' }, media: { type: 'object', properties: { type: { type: 'string', enum: ['photo', 'video', 'document'] }, url: { type: 'string' } } } } } })
    @ApiResponse({ type: Object })
    async editMessage(@Param('mobile') mobile: string, @Body() options: { chatId: string; messageId: number; text?: string; media?: { type: 'photo' | 'video' | 'document'; url: string } }) {
        return this.telegramService.editMessage(mobile, options);
    }

    @Post('chat/settings/:mobile')
    @ApiOperation({ summary: 'Update chat settings' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { chatId: { type: 'string' }, title: { type: 'string' }, about: { type: 'string' }, photo: { type: 'string' }, slowMode: { type: 'number' }, linkedChat: { type: 'string' }, defaultSendAs: { type: 'string' }, username: { type: 'string' } } } })
    @ApiResponse({ type: Object })
    async updateChatSettings(@Param('mobile') mobile: string, @Body() settings: { chatId: string; title?: string; about?: string; photo?: string; slowMode?: number; linkedChat?: string; defaultSendAs?: string; username?: string }) {
        return this.telegramService.updateChatSettings(mobile, settings);
    }

    @Post('media/batch/:mobile')
    @ApiOperation({ summary: 'Send multiple media files in batch' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { chatId: { type: 'string' }, media: { type: 'array', items: { type: 'object', properties: { type: { type: 'string', enum: ['photo', 'video', 'document'] }, url: { type: 'string' }, caption: { type: 'string' }, fileName: { type: 'string' } } } }, silent: { type: 'boolean' }, scheduleDate: { type: 'number' } } } })
    @ApiResponse({ type: Object })
    async sendMediaBatch(@Param('mobile') mobile: string, @Body() options: { chatId: string; media: Array<{ type: 'photo' | 'video' | 'document'; url: string; caption?: string; fileName?: string }>; silent?: boolean; scheduleDate?: number }) {
        return this.telegramService.sendMediaBatch(mobile, options);
    }

    @Get('security/status/:mobile')
    @ApiOperation({ summary: 'Get account security status — 2FA, sessions, profile (live Telegram check)' })
    @ApiParam({ name: 'mobile' })
    async getSecurityStatus(@Param('mobile') mobile: string) {
        return this.telegramService.getSecurityStatus(mobile);
    }

    @Get('file/url/:mobile')
    @ApiOperation({ summary: 'Get downloadable URL for a file' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ name: 'url', required: true })
    @ApiQuery({ name: 'filename', required: true })
    @ApiResponse({ type: String })
    async getFileUrl(@Param('mobile') mobile: string, @Query('url') url: string, @Query('filename') filename: string): Promise<string> {
        return this.telegramService.getFileUrl(mobile, url, filename);
    }

    @Get('messages/stats/:mobile')
    @ApiOperation({ summary: 'Get message statistics' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { chatId: { type: 'string' }, period: { type: 'string', enum: ['day', 'week', 'month'] }, fromDate: { type: 'string', format: 'date-time' } } } })
    @ApiResponse({ type: Object })
    async getMessageStats(@Param('mobile') mobile: string, @Body() options: { chatId: string; period: 'day' | 'week' | 'month'; fromDate?: Date }) {
        return this.telegramService.getMessageStats(mobile, options);
    }

    @Get('chats/top-private/:mobile')
    @ApiOperation({ 
        summary: 'Get top private chats with smart activity-based filtering',
        description: 'Retrieves top private chats ranked by engagement score using advanced filtering. ' +
                     'Uses time-decay scoring, conversation patterns, and dialog metadata for accurate results. ' +
                     'Considers recency, mutual engagement, reply chains, and call history. ' +
                     'Supports configurable limit (default: 10, max: 50).'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({
        name: 'limit',
        required: false,
        type: Number,
        description: 'Maximum number of top chats to return (default: 10, min: 1, max: 50)'})
    @ApiQuery({
        name: 'enrichMedia',
        required: false,
        type: Boolean,
        description: 'Include detailed per-type media breakdown (photo, video, document, etc). Slower due to extra API calls per chat.'})
    @ApiQuery({
        name: 'offsetDate',
        required: false,
        type: Number,
        description: 'Unix timestamp from pagination.nextOffsetDate of previous response. Omit for first page.' })
    @ApiResponse({
        status: 200,
        description: 'Top private chats retrieved successfully',
        schema: {
            type: 'object',
            properties: {
                items: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            chatId: { type: 'string' },
                            name: { type: 'string', description: 'Display name' },
                            username: { type: 'string', nullable: true },
                            phone: { type: 'string', nullable: true },
                            totalMessages: { type: 'number' },
                            mediaCount: { type: 'number', description: 'Photo + video count (always present)' },
                            interactionScore: { type: 'number', description: 'Engagement score (higher = more active)' },
                            lastMessageDate: { type: 'string', nullable: true, description: 'ISO 8601 date of last message' },
                            media: {
                                type: 'object', nullable: true,
                                description: 'Detailed media breakdown (null when enrichMedia=false)',
                                properties: {
                                    photo: { type: 'number' }, video: { type: 'number' }, roundVideo: { type: 'number' },
                                    document: { type: 'number' }, voice: { type: 'number' }, gif: { type: 'number' },
                                    audio: { type: 'number' }, link: { type: 'number' }, totalMedia: { type: 'number' } }
                            },
                            calls: {
                                type: 'object',
                                description: 'Call summary',
                                properties: {
                                    totalCalls: { type: 'number' }, incomingCalls: { type: 'number' },
                                    outgoingCalls: { type: 'number' }, missedCalls: { type: 'number' },
                                    videoCalls: { type: 'number' }, audioCalls: { type: 'number' },
                                    totalDuration: { type: 'number', description: 'Seconds' },
                                    averageDuration: { type: 'number', description: 'Seconds' },
                                    longestCall: { type: 'number', description: 'Seconds' },
                                    lastCallDate: { type: 'string', nullable: true } }
                            } }
                    }
                },
                pagination: {
                    type: 'object',
                    properties: {
                        count: { type: 'number', description: 'Number of items returned' },
                        hasMore: { type: 'boolean' },
                        previousOffsetDate: { type: 'number', description: 'The offsetDate that was passed in (for prev button)' },
                        nextOffsetDate: { type: 'number', description: 'Pass as offsetDate for next page' } }
                }
            }
        }
    })
    @ApiResponse({ status: 500, description: 'Internal Server Error' })
    async getTopPrivateChats(
        @Param('mobile') mobile: string,
        @Query('limit') limit?: number,
        @Query('enrichMedia') enrichMedia?: boolean,
        @Query('offsetDate') offsetDate?: number
    ) {
        const enrich = enrichMedia === true || enrichMedia === ('true' as unknown as boolean);
        const offset = offsetDate ? Number(offsetDate) : undefined;
        return this.telegramService.getTopPrivateChats(mobile, limit, enrich, offset);
    }

    @Get('messages/self-msg-info/:mobile')
    @ApiOperation({ 
        summary: 'Get statistics about media messages in saved messages',
        description: 'Retrieves comprehensive statistics about photos, videos, and movies in saved messages (self chat). ' +
                     'Uses memory-efficient iterMessages for processing large message histories. ' +
                     'Supports configurable limit for analysis scope (default: 500, max: 10000).'
    })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiQuery({ 
        name: 'limit', 
        required: false, 
        type: Number,
        description: 'Maximum number of messages to analyze (default: 500, max: 10000)',
        minimum: 1,
        maximum: 10000
    })
    @ApiResponse({ 
        status: 200,
        description: 'Self messages statistics retrieved successfully',
        schema: {
            type: 'object',
            properties: {
                total: { type: 'number', description: 'Total messages in saved messages' },
                photoCount: { type: 'number', description: 'Total photos' },
                videoCount: { type: 'number', description: 'Total videos' },
                movieCount: { 
                    type: 'number', 
                    description: 'Messages containing movie-related keywords (links, shared content)' 
                },
                ownPhotoCount: { type: 'number', description: 'Photos sent by user' },
                otherPhotoCount: { type: 'number', description: 'Photos received from others' },
                ownVideoCount: { type: 'number', description: 'Videos sent by user' },
                otherVideoCount: { type: 'number', description: 'Videos received from others' },
                analyzedMessages: { 
                    type: 'number', 
                    description: 'Number of messages actually analyzed' 
                }
            }
        }
    })
    @ApiResponse({ status: 400, description: 'Bad Request - invalid limit parameter' })
    @ApiResponse({ status: 500, description: 'Internal Server Error' })
    async getSelfMsgsInfo(
        @Param('mobile') mobile: string,
        @Query('limit') limit?: number
    ) {
        if (limit !== undefined && (limit < 1 || limit > 10000)) {
            throw new BadRequestException('Limit must be between 1 and 10000.');
        }
        return this.telegramService.getSelfMsgsInfo(mobile, limit);
    }

    @Post('bots/add-to-channel/:mobile')
    @ApiOperation({ summary: 'Add bots to channel with admin privileges' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ schema: { type: 'object', properties: { channelIds: { type: 'array', items: { type: 'string' }, description: 'Array of channel IDs to add bots to. If not provided, will use default channels from environment variables.' } } } })
    @ApiResponse({ type: Object })
    async addBotsToChannel(@Param('mobile') mobile: string, @Body() body: { channelIds?: string[] }) {
        return this.telegramService.addBotsToChannel(mobile, body.channelIds);
    }

    @Post('bot/create/:mobile')
    @ApiOperation({ summary: 'Create a new bot using BotFather' })
    @ApiParam({ name: 'mobile', description: 'Mobile number', required: true })
    @ApiBody({ type: CreateTgBotDto })
    @ApiResponse({ type: Object, schema: { properties: { botToken: { type: 'string', description: 'The token to access HTTP Bot API' }, username: { type: 'string', description: 'The username of the created bot' } } } })
    async createBot(@Param('mobile') mobile: string, @Body() createBotDto: CreateTgBotDto) {
        return this.telegramService.createBot(mobile, createBotDto);
    }

    // ════════════════════════════════════════════════════════════
    // Redis Config Audit & Cleanup
    // ════════════════════════════════════════════════════════════

    @Get('config/audit-stale')
    @ApiOperation({
        summary: 'Audit stale TG configs in Redis',
        description: 'Scans tg:config:* keys for stale apiIds not in the custom credentials pool. ' +
            'Dry-run by default — pass ?execute=true to actually delete stale configs.'
    })
    @ApiQuery({ name: 'execute', required: false, type: Boolean, description: 'Set to true to delete stale configs' })
    @ApiQuery({ name: 'mobile', required: false, type: String, description: 'Audit a single mobile instead of all' })
    @ApiResponse({ status: 200 })
    async auditStaleConfigs(
        @Query('execute') execute?: string,
        @Query('mobile') mobile?: string,
    ) {
        const shouldExecute = execute === 'true';
        const validApiIds = new Set(getTelegramCredentialPool().map(c => c.apiId));
        const redis = RedisClient.getClient();

        const result: {
            totalScanned: number;
            staleConfigs: Array<{ mobile: string; apiId: number; deviceModel: string; deleted: boolean }>;
            validConfigs: number;
            noConfigKeys: number;
            errors: string[];
        } = {
            totalScanned: 0,
            staleConfigs: [],
            validConfigs: 0,
            noConfigKeys: 0,
            errors: [] };

        try {
            let keys: string[] = [];

            if (mobile) {
                // Single mobile audit
                keys = [`tg:config:${mobile}`];
            } else {
                // Scan all tg:config:* keys (SCAN is safe for production, unlike KEYS)
                let cursor = '0';
                do {
                    const [nextCursor, batch] = await redis.scan(cursor, 'MATCH', 'tg:config:*', 'COUNT', 200);
                    cursor = nextCursor;
                    keys.push(...batch);
                } while (cursor !== '0');
            }

            result.totalScanned = keys.length;

            for (const key of keys) {
                try {
                    const raw = await redis.get(key);
                    if (!raw) {
                        result.noConfigKeys++;
                        continue;
                    }

                    const config = JSON.parse(raw);
                    const apiId = config._apiId;
                    const mobileFromKey = key.replace('tg:config:', '');

                    if (!apiId || !validApiIds.has(apiId)) {
                        const entry = {
                            mobile: mobileFromKey,
                            apiId: apiId || 0,
                            deviceModel: config.deviceModel || 'unknown',
                            deleted: false };

                        if (shouldExecute) {
                            await redis.del(key);
                            // Also clear proxy mapping so fresh config gets fresh proxy
                            await redis.del(`tg:proxy_map:${mobileFromKey}`);
                            entry.deleted = true;
                        }

                        result.staleConfigs.push(entry);
                    } else {
                        result.validConfigs++;
                    }
                } catch (err: any) {
                    result.errors.push(`${key}: ${err.message}`);
                }
            }
        } catch (err: any) {
            result.errors.push(`Scan error: ${err.message}`);
        }

        return {
            mode: shouldExecute ? 'EXECUTE' : 'DRY_RUN',
            validApiIds: [...validApiIds],
            ...result,
            summary: shouldExecute
                ? `Deleted ${result.staleConfigs.filter(s => s.deleted).length} stale configs out of ${result.totalScanned} total`
                : `Found ${result.staleConfigs.length} stale configs out of ${result.totalScanned} total (pass ?execute=true to delete)` };
    }
}
