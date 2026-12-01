import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { MediaType } from './media-operations.dto';

export class MediaItemDto {
    @ApiProperty({ description: 'Message ID'})
    messageId: number;

    @ApiProperty({ description: 'Chat ID'})
    chatId: string;

    @ApiProperty({ description: 'Media type', enum: MediaType})
    type: MediaType;

    @ApiProperty({ description: 'Message date (Unix timestamp)'})
    date: number;

    @ApiPropertyOptional({ description: 'Caption text'})
    caption?: string;

    @ApiPropertyOptional({ description: 'File size in bytes'})
    fileSize?: number;

    @ApiPropertyOptional({ description: 'MIME type'})
    mimeType?: string;

    @ApiPropertyOptional({ description: 'Filename'})
    filename?: string;

    @ApiPropertyOptional({ description: 'Thumbnail (base64 encoded)'})
    thumbnail?: string;

    @ApiPropertyOptional({ description: 'Width in pixels (for images/videos)'})
    width?: number;

    @ApiPropertyOptional({ description: 'Height in pixels (for images/videos)'})
    height?: number;

    @ApiPropertyOptional({ description: 'Duration in seconds (for video/voice)'})
    duration?: number;

    @ApiPropertyOptional({ description: 'Additional media details' })
    mediaDetails?: Record<string, any>;
}

export class PaginationDto {
    @ApiProperty({ description: 'Current page number (1-indexed)'})
    page: number;

    @ApiProperty({ description: 'Items per page'})
    limit: number;

    @ApiProperty({ description: 'Total number of items in current page'})
    total: number;

    @ApiProperty({ description: 'Total number of pages (if known, -1 for unknown)'})
    totalPages: number;

    @ApiProperty({ description: 'Whether there are more items available'})
    hasMore: boolean;

    @ApiPropertyOptional({ description: 'Message ID to use as maxId for next page (get messages with ID less than this)'})
    nextMaxId?: number;

    @ApiPropertyOptional({ description: 'Message ID to use as maxId for previous page'})
    prevMaxId?: number;

    @ApiPropertyOptional({ description: 'First message ID in current page'})
    firstMessageId?: number;

    @ApiPropertyOptional({ description: 'Last message ID in current page'})
    lastMessageId?: number;
}
