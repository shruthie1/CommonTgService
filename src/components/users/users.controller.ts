import { Controller, Get, Post, Body, Param, Patch, Query, BadRequestException } from '@nestjs/common';
import { UsersService } from './users.service';
import { User } from './schemas/user.schema';
import {
  ApiTags,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiBody,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiNotFoundResponse,
  ApiBadRequestResponse } from '@nestjs/swagger';
import { SearchUserDto } from './dto/search-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { ExecuteUserQueryDto } from './dto/execute-user-query.dto';

@ApiTags('Telegram Users')
@Controller('user')
export class UsersController {
  constructor(private readonly usersService: UsersService) { }

  @Post()
  @ApiOperation({ summary: 'Create a new user' })
  @ApiBody({ type: CreateUserDto })
  @ApiCreatedResponse({ type: User })
  async create(@Body() createUserDto: CreateUserDto) {
    return this.usersService.create(createUserDto);
  }

  @Get('/search')
  @ApiOperation({ summary: 'Search users' })
  @ApiQuery({ name: 'tgId', required: false, description: 'Telegram ID' })
  @ApiQuery({ name: 'mobile', required: false, description: 'Mobile number' })
  @ApiQuery({ name: 'twoFA', required: false, description: '2FA status', type: Boolean })
  @ApiQuery({ name: 'expired', required: false, description: 'Expiration status', type: Boolean })
  @ApiQuery({ name: 'session', required: false, description: 'Session string' })
  @ApiQuery({ name: 'firstName', required: false, description: 'First name (partial match)' })
  @ApiQuery({ name: 'lastName', required: false, description: 'Last name' })
  @ApiQuery({ name: 'username', required: false, description: 'Telegram username' })
  @ApiQuery({ name: 'gender', required: false, description: 'Gender' })
  @ApiQuery({ name: 'demoGiven', required: false, description: 'Demo given status', type: Boolean })
  @ApiQuery({ name: 'starred', required: false, description: 'Starred status', type: Boolean })
  @ApiOkResponse({ type: [User] })
  async search(@Query() queryParams: SearchUserDto): Promise<User[]> {
    return this.usersService.search(queryParams);
  }

  @Get('top-relationships')
  @ApiOperation({ summary: 'Get users ranked by relationship quality' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'minScore', required: false, type: Number })
  @ApiQuery({ name: 'gender', required: false, type: String })
  @ApiQuery({ name: 'excludeTwoFA', required: false, type: Boolean })
  @ApiOkResponse({ schema: { type: 'object', properties: { users: { type: 'array' }, total: { type: 'number' }, page: { type: 'number' }, limit: { type: 'number' }, totalPages: { type: 'number' } } } })
  async topRelationships(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('minScore') minScore?: string,
    @Query('gender') gender?: string,
    @Query('excludeTwoFA') excludeTwoFA?: string,
  ) {
    const pageNum = page ? parseInt(page, 10) : undefined;
    const limitNum = limit ? parseInt(limit, 10) : undefined;
    const minScoreNum = minScore ? parseFloat(minScore) : undefined;

    // Guard against NaN from non-numeric query strings — an unguarded NaN flows into the
    // Mongo query (e.g. {bestScore:{$gt:NaN}} matches nothing) and silently returns an empty
    // leaderboard with no error. (Mirrors the guards already on /top-interacted.)
    if (pageNum !== undefined && (isNaN(pageNum) || pageNum < 1)) {
      throw new BadRequestException('Page must be a positive integer');
    }
    if (limitNum !== undefined && (isNaN(limitNum) || limitNum < 1 || limitNum > 100)) {
      throw new BadRequestException('Limit must be between 1 and 100');
    }
    if (minScoreNum !== undefined && (isNaN(minScoreNum) || minScoreNum < 0)) {
      throw new BadRequestException('minScore must be a non-negative number');
    }

    return this.usersService.topRelationships({
      page: pageNum,
      limit: limitNum,
      minScore: minScoreNum,
      gender,
      excludeTwoFA: excludeTwoFA === 'true' });
  }

  @Get('top-interacted')
  @ApiOperation({ summary: 'Get users ranked by interaction score' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'minScore', required: false, type: Number })
  @ApiQuery({ name: 'minCalls', required: false, type: Number })
  @ApiQuery({ name: 'minPhotos', required: false, type: Number })
  @ApiQuery({ name: 'minVideos', required: false, type: Number })
  @ApiQuery({ name: 'excludeTwoFA', required: false, type: Boolean })
  @ApiQuery({ name: 'excludeAudited', required: false, type: Boolean })
  @ApiQuery({ name: 'gender', required: false, type: String })
  @ApiQuery({ name: 'starred', required: false, type: Boolean })
  @ApiOkResponse({ schema: { type: 'object', properties: { users: { type: 'array' }, total: { type: 'number' }, page: { type: 'number' }, limit: { type: 'number' }, totalPages: { type: 'number' } } } })
  async getTopInteractionUsers(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('minScore') minScore?: string,
    @Query('minCalls') minCalls?: string,
    @Query('minPhotos') minPhotos?: string,
    @Query('minVideos') minVideos?: string,
    @Query('excludeTwoFA') excludeTwoFA?: string,
    @Query('excludeAudited') excludeAudited?: string,
    @Query('gender') gender?: string,
    @Query('starred') starred?: string,
  ) {
    const pageNum = page ? parseInt(page, 10) : undefined;
    const limitNum = limit ? parseInt(limit, 10) : undefined;
    const minScoreNum = minScore ? parseFloat(minScore) : undefined;
    const minCallsNum = minCalls ? parseInt(minCalls, 10) : undefined;
    const minPhotosNum = minPhotos ? parseInt(minPhotos, 10) : undefined;
    const minVideosNum = minVideos ? parseInt(minVideos, 10) : undefined;

    if (pageNum !== undefined && (isNaN(pageNum) || pageNum < 1)) {
      throw new BadRequestException('Page must be a positive integer');
    }
    if (limitNum !== undefined && (isNaN(limitNum) || limitNum < 1 || limitNum > 100)) {
      throw new BadRequestException('Limit must be between 1 and 100');
    }
    if (minScoreNum !== undefined && (isNaN(minScoreNum) || minScoreNum < 0)) {
      throw new BadRequestException('minScore must be a non-negative number');
    }
    if (minCallsNum !== undefined && (isNaN(minCallsNum) || minCallsNum < 0)) {
      throw new BadRequestException('minCalls must be a non-negative integer');
    }
    if (minPhotosNum !== undefined && (isNaN(minPhotosNum) || minPhotosNum < 0)) {
      throw new BadRequestException('minPhotos must be a non-negative integer');
    }
    if (minVideosNum !== undefined && (isNaN(minVideosNum) || minVideosNum < 0)) {
      throw new BadRequestException('minVideos must be a non-negative integer');
    }

    const excludeTwoFABool = excludeTwoFA === 'true' ? true : (excludeTwoFA === 'false' ? false : undefined);
    const excludeAuditedBool = excludeAudited === 'true';

    return this.usersService.top({
      page: pageNum,
      limit: limitNum,
      minScore: minScoreNum,
      minCalls: minCallsNum,
      minPhotos: minPhotosNum,
      minVideos: minVideosNum,
      excludeTwoFA: excludeTwoFABool,
      excludeAudited: excludeAuditedBool,
      gender,
      starred: starred === 'true' ? true : undefined });
  }

  @Get('leaderboard')
  @ApiOperation({ summary: 'Get ranked users for leaderboard by aspect' })
  @ApiQuery({ name: 'aspect', required: true, type: String, description: 'Aspect to rank by: msgs, totalChats, personalChats, channels, contacts, totalCalls, incomingCalls, outgoingCalls, videoCalls, totalMedia, otherPhotos, otherVideos, ownPhotos, ownVideos, movieCount, relationshipScore, relationshipBestScore, engagement, recency' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Number of top users to return (default: 25, max: 100)' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        ranked: { type: 'array' },
        stats: {
          type: 'object',
          properties: {
            highest: { type: 'number' },
            average: { type: 'number' },
            withValue: { type: 'number' },
          },
        },
      },
    },
  })
  async leaderboard(
    @Query('aspect') aspect: string,
    @Query('limit') limit?: string,
  ) {
    if (!aspect) throw new BadRequestException('aspect query parameter is required');
    return this.usersService.leaderboard({
      aspect,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('summary')
  @ApiOperation({ summary: 'Get aggregated user stats for dashboard' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        total: { type: 'number' },
        active: { type: 'number' },
        starred: { type: 'number' },
        expired: { type: 'number' },
        withTwoFA: { type: 'number' },
        withCalls: { type: 'number' },
        withRelationship: { type: 'number' },
        avgMsgs: { type: 'number' },
        avgContacts: { type: 'number' },
        avgChats: { type: 'number' },
        totalMsgs: { type: 'number' },
        totalCalls: { type: 'number' },
        totalContacts: { type: 'number' },
        genderBreakdown: { type: 'object' },
      },
    },
  })
  async summary() {
    return this.usersService.summary();
  }

  @Get('paginated')
  @ApiOperation({ summary: 'Get paginated users with search and filters' })
  @ApiQuery({ name: 'page', required: false, type: Number, description: 'Page number (default: 1)' })
  @ApiQuery({ name: 'limit', required: false, type: Number, description: 'Items per page (default: 50, max: 200)' })
  @ApiQuery({ name: 'sortBy', required: false, type: String, description: 'Sort field (default: lastActive)' })
  @ApiQuery({ name: 'sortOrder', required: false, type: String, description: 'asc or desc (default: desc)' })
  @ApiQuery({ name: 'search', required: false, type: String, description: 'Search by name, mobile, username, or tgId' })
  @ApiQuery({ name: 'filter', required: false, type: String, description: 'all | active | starred | expired | withCalls' })
  @ApiOkResponse({
    schema: {
      type: 'object',
      properties: {
        users: { type: 'array' },
        total: { type: 'number' },
        page: { type: 'number' },
        limit: { type: 'number' },
        totalPages: { type: 'number' },
      },
    },
  })
  async paginated(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('search') search?: string,
    @Query('filter') filter?: string,
  ) {
    return this.usersService.paginated({
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy: sortBy || undefined,
      sortOrder: (sortOrder === 'asc' ? 'asc' : 'desc') as 'asc' | 'desc',
      search: search || undefined,
      filter: (filter as any) || undefined,
    });
  }

  @Get()
  @ApiOperation({ summary: 'Get all users with optional sorting' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'skip', required: false, type: Number })
  @ApiQuery({ name: 'sortBy', required: false, type: String, description: 'Field to sort by (e.g. msgs, totalChats, contacts, calls.totalCalls, score, lastActive, otherPhotoCount, otherVideoCount, relationships.score)' })
  @ApiQuery({ name: 'sortOrder', required: false, type: String, description: 'Sort order: asc or desc (default: desc)' })
  @ApiOkResponse({ type: [User] })
  async findAll(
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    const limitNum = limit ? parseInt(limit, 10) : 100;
    const skipNum = skip ? parseInt(skip, 10) : 0;

    if (isNaN(limitNum) || limitNum < 1) {
      throw new BadRequestException('Limit must be a positive integer');
    }
    if (isNaN(skipNum) || skipNum < 0) {
      throw new BadRequestException('Skip must be a non-negative integer');
    }

    const sort = sortBy ? { [sortBy]: (sortOrder === 'asc' ? 1 : -1) as 1 | -1 } : undefined;
    return this.usersService.findAllSorted(limitNum, skipNum, sort);
  }

  @Get(':mobile/relationships')
  @ApiOperation({ summary: 'Get relationship details for a specific user' })
  @ApiParam({ name: 'mobile', description: 'User mobile number', type: String })
  @ApiOkResponse({ type: User })
  @ApiNotFoundResponse({ description: 'User not found.' })
  async getUserRelationships(@Param('mobile') mobile: string) {
    return this.usersService.getUserRelationships(mobile);
  }

  @Get('aggregate-sort')
  @ApiOperation({ summary: 'Sort users by computed/nested fields (global)' })
  @ApiQuery({ name: 'field', required: true, type: String, description: 'Computed field: intimateTotal, privateMsgsTopContacts, privateMediaTopContacts, privateVoiceTotal, privateMsgsBestContact, relTopIntimate, relTopMedia, relTopVoice, relCommonChats, relTopCalls, relMeaningfulCalls, relMutualContacts, callPartners, totalCallDuration, longestCall, missedCalls, privateMsgsCallPartners' })
  @ApiQuery({ name: 'sortOrder', required: false, type: String, description: 'asc or desc (default: desc)' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'skip', required: false, type: Number })
  @ApiOkResponse({ type: [User] })
  @ApiBadRequestResponse({ description: 'Unknown computed field.' })
  async aggregateSort(
    @Query('field') field: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
  ) {
    if (!field) throw new BadRequestException('field is required');
    const order = sortOrder === 'asc' ? 1 : -1;
    const limitNum = limit ? parseInt(limit, 10) : 20;
    const skipNum = skip ? parseInt(skip, 10) : 0;
    if (!Number.isInteger(limitNum) || limitNum < 1) {
      throw new BadRequestException('Limit must be a positive integer');
    }
    if (!Number.isInteger(skipNum) || skipNum < 0) {
      throw new BadRequestException('Skip must be a non-negative integer');
    }
    return this.usersService.aggregateSort(field, order as 1 | -1, limitNum, skipNum);
  }

  @Post('aggregate-sort/query')
  @ApiOperation({ summary: 'Sort users by computed/nested fields with a MongoDB filter' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['field'],
      properties: {
        field: { type: 'string' },
        sortOrder: { type: 'string', enum: ['asc', 'desc'] },
        query: { type: 'object', additionalProperties: true },
        limit: { type: 'number' },
        skip: { type: 'number' },
      },
    },
  })
  @ApiOkResponse({ type: [User] })
  @ApiBadRequestResponse({ description: 'Unknown computed field or invalid pagination.' })
  async aggregateSortQuery(
    @Body() requestBody: {
      field?: string;
      sortOrder?: string;
      query?: Record<string, unknown>;
      limit?: number;
      skip?: number;
    },
  ) {
    const { field, sortOrder, query = {}, limit, skip } = requestBody || {};
    if (!field) throw new BadRequestException('field is required');

    const limitNum = limit !== undefined ? Number(limit) : 20;
    const skipNum = skip !== undefined ? Number(skip) : 0;
    if (!Number.isInteger(limitNum) || limitNum < 1) {
      throw new BadRequestException('Limit must be a positive integer');
    }
    if (!Number.isInteger(skipNum) || skipNum < 0) {
      throw new BadRequestException('Skip must be a non-negative integer');
    }

    const order = sortOrder === 'asc' ? 1 : -1;
    return this.usersService.aggregateSort(field, order as 1 | -1, limitNum, skipNum, query as any);
  }

  @Post('composite-rank')
  @ApiOperation({
    summary: 'Rank users by a weighted composite of multiple stat signals',
    description: 'composite = Σ weight·ln(1+value) over the selected signals, sorted descending. With one signal it is equivalent to sorting by that field. Optional query pre-filters (e.g. createdAt range, starred). Signals: bestScore, relScore, intimate, voice, media, calls, videoCalls, meaningfulCalls, callPartners, msgs, contacts.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['signals'],
      properties: {
        signals: {
          type: 'array',
          items: {
            type: 'object',
            required: ['field'],
            properties: {
              field: { type: 'string' },
              weight: { type: 'number', description: 'Optional; defaults to a per-signal weight' },
            },
          },
        },
        query: { type: 'object', additionalProperties: true },
        limit: { type: 'number' },
        skip: { type: 'number' },
      },
    },
  })
  @ApiOkResponse({ type: [User] })
  @ApiBadRequestResponse({ description: 'No signals, unknown signal, or invalid pagination.' })
  async compositeRank(
    @Body() requestBody: {
      signals?: Array<{ field?: string; weight?: number }>;
      query?: Record<string, unknown>;
      limit?: number;
      skip?: number;
    },
  ) {
    const { signals, query = {}, limit, skip } = requestBody || {};
    if (!Array.isArray(signals) || signals.length === 0) {
      throw new BadRequestException('signals must be a non-empty array');
    }
    const cleanedSignals = signals
      .filter((s): s is { field: string; weight?: number } => !!s && typeof s.field === 'string' && s.field.length > 0)
      .map((s) => ({ field: s.field, weight: s.weight }));
    if (cleanedSignals.length === 0) {
      throw new BadRequestException('signals must each have a field');
    }

    const limitNum = limit !== undefined ? Number(limit) : 20;
    const skipNum = skip !== undefined ? Number(skip) : 0;
    if (!Number.isInteger(limitNum) || limitNum < 1) {
      throw new BadRequestException('Limit must be a positive integer');
    }
    if (!Number.isInteger(skipNum) || skipNum < 0) {
      throw new BadRequestException('Skip must be a non-negative integer');
    }

    return this.usersService.compositeRank(cleanedSignals, limitNum, skipNum, query as any);
  }

  @Post('recompute-score/:mobile')
  @ApiOperation({ summary: 'Recompute relationship score (live Telegram connection)' })
  @ApiParam({ name: 'mobile', description: 'User mobile number', type: String })
  @ApiOkResponse({ type: User })
  @ApiNotFoundResponse({ description: 'User not found.' })
  async recomputeScore(@Param('mobile') mobile: string) {
    await this.usersService.computeRelationshipScore(mobile);
    return this.usersService.getUserRelationships(mobile);
  }

  @Get(':tgId')
  @ApiOperation({ summary: 'Get user by tgId' })
  @ApiParam({ name: 'tgId', description: 'Telegram user ID', type: String })
  @ApiOkResponse({ type: User })
  @ApiNotFoundResponse({ description: 'User not found.' })
  async findOne(@Param('tgId') tgId: string) {
    return this.usersService.findOne(tgId);
  }

  @Patch(':tgId')
  @ApiOperation({ summary: 'Update user by tgId' })
  @ApiParam({ name: 'tgId', description: 'Telegram user ID', type: String })
  @ApiBody({ type: UpdateUserDto })
  @ApiOkResponse({ schema: { type: 'number', description: 'Number of modified documents' } })
  @ApiNotFoundResponse({ description: 'User not found.' })
  async update(@Param('tgId') tgId: string, @Body() updateUserDto: UpdateUserDto) {
    return this.usersService.update(tgId, updateUserDto);
  }

  @Patch(':mobile/star')
  @ApiOperation({ summary: 'Toggle starred status for a user' })
  @ApiParam({ name: 'mobile', description: 'User mobile number', type: String })
  @ApiOkResponse({ schema: { type: 'object', properties: { mobile: { type: 'string' }, starred: { type: 'boolean' } } } })
  @ApiNotFoundResponse({ description: 'User not found.' })
  async toggleStar(@Param('mobile') mobile: string) {
    return this.usersService.toggleStar(mobile);
  }

  @Patch(':tgId/expire')
  @ApiOperation({ summary: 'Mark user as expired (soft delete)' })
  @ApiParam({ name: 'tgId', description: 'Telegram user ID', type: String })
  @ApiOkResponse({ description: 'User marked as expired.' })
  @ApiNotFoundResponse({ description: 'User not found.' })
  async expire(@Param('tgId') tgId: string) {
    // Operator request: an account-level retirement, not a session verdict (retire guard).
    return this.usersService.delete(tgId, 'User deleted', { operator: true });
  }

  @Post('query')
  @ApiOperation({ summary: 'Execute custom MongoDB query' })
  @ApiBody({ type: ExecuteUserQueryDto })
  @ApiOkResponse({ type: [User] })
  async executeQuery(@Body() requestBody: ExecuteUserQueryDto): Promise<any> {
    const { query, sort, limit, skip } = requestBody;
    return this.usersService.executeQuery(query, sort, limit, skip);
  }

  @Post('count')
  @ApiOperation({ summary: 'Count users matching a MongoDB query under default list scoping' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: { query: { type: 'object', additionalProperties: true } },
    },
  })
  @ApiOkResponse({ schema: { type: 'object', properties: { total: { type: 'number' } } } })
  async countQuery(@Body() requestBody: { query?: Record<string, unknown> }): Promise<{ total: number }> {
    const total = await this.usersService.countDocuments((requestBody?.query || {}) as any);
    return { total };
  }

  @Post('query/paginated')
  @ApiOperation({ summary: 'Execute custom MongoDB query with real total and totalPages' })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        query: { type: 'object', additionalProperties: true },
        sort: { type: 'object', additionalProperties: true },
        page: { type: 'number', default: 1 },
        limit: { type: 'number', default: 20 },
      },
    },
  })
  async executeQueryPaginated(
    @Body() requestBody: {
      query?: Record<string, unknown>;
      sort?: Record<string, 1 | -1>;
      page?: number;
      limit?: number;
    },
  ) {
    const { query = {}, sort, page = 1, limit = 20 } = requestBody || {};
    return this.usersService.executeQueryPaginated(query as any, sort, page, limit);
  }
}
