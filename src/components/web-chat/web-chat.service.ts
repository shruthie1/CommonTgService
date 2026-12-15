import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { WebChatUser, WebChatUserDocument } from './schemas/web-chat-user.schema';

export interface WebChatStateDto {
  webUserId: string;
  clientId: string;
  stage: string;
  totalPaid: number;
  highestPaid: number;
  callCredits: number;
  watchedVideos: number[];
  linkedMobile?: string;
}

export interface UpsertWebChatStateDto {
  webUserId: string;
  clientId: string;
  stage?: string;
  linkedMobile?: string;
  watchedVideos?: number[];
}

export interface ConsumeWebChatCreditDto {
  webUserId: string;
  clientId: string;
}

export interface ConsumeWebChatCreditResult {
  ok: boolean;
  callCredits: number;
}

@Injectable()
export class WebChatService {
  constructor(
    @InjectModel(WebChatUser.name)
    private readonly webChatUserModel: Model<WebChatUserDocument>,
  ) {}

  async getState(webUserId: string, clientId: string): Promise<WebChatStateDto> {
    const normalizedWebUserId = this.requireNonEmpty(webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(clientId, 'clientId').toLowerCase();

    const doc = await this.webChatUserModel
      .findOne({ webUserId: normalizedWebUserId, clientId: normalizedClientId })
      .lean()
      .exec();

    return {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      stage: doc?.stage ?? 'chat',
      totalPaid: doc?.totalPaid ?? 0,
      highestPaid: doc?.highestPaid ?? 0,
      callCredits: doc?.callCredits ?? 0,
      watchedVideos: Array.isArray(doc?.watchedVideos) ? doc.watchedVideos : [],
      linkedMobile: doc?.linkedMobile,
    };
  }

  async upsertState(dto: UpsertWebChatStateDto): Promise<WebChatStateDto> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();

    const setFields: Record<string, unknown> = {
      lastSeenAt: new Date(),
    };
    const setOnInsertFields: Record<string, unknown> = {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      totalPaid: 0,
      highestPaid: 0,
      callCredits: 0,
      paidUtrs: [],
      paidImageHashes: [],
    };

    if (typeof dto.stage === 'string' && dto.stage.trim()) {
      setFields.stage = dto.stage.trim();
    } else {
      setOnInsertFields.stage = 'chat';
    }

    if (typeof dto.linkedMobile === 'string' && dto.linkedMobile.trim()) {
      setFields.linkedMobile = dto.linkedMobile.trim();
    }

    const cleanWatched = Array.isArray(dto.watchedVideos)
      ? Array.from(
          new Set(
            dto.watchedVideos
              .map((v) => Number(v))
              .filter((n) => Number.isInteger(n) && n > 0),
          ),
        ).slice(0, 50)
      : [];

    const updateDoc: Record<string, unknown> = {
      $set: setFields,
      $setOnInsert: setOnInsertFields,
    };
    if (cleanWatched.length > 0) {
      updateDoc.$addToSet = { watchedVideos: { $each: cleanWatched } };
    } else {
      setOnInsertFields.watchedVideos = [];
    }

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        { webUserId: normalizedWebUserId, clientId: normalizedClientId },
        updateDoc,
        { upsert: true, returnDocument: 'after', lean: true },
      )
      .exec();

    return {
      webUserId: normalizedWebUserId,
      clientId: normalizedClientId,
      stage: updated?.stage ?? 'chat',
      totalPaid: updated?.totalPaid ?? 0,
      highestPaid: updated?.highestPaid ?? 0,
      callCredits: updated?.callCredits ?? 0,
      watchedVideos: Array.isArray(updated?.watchedVideos) ? updated.watchedVideos : [],
      linkedMobile: updated?.linkedMobile,
    };
  }

  async consumeCredit(dto: ConsumeWebChatCreditDto): Promise<ConsumeWebChatCreditResult> {
    const normalizedWebUserId = this.requireNonEmpty(dto?.webUserId, 'webUserId');
    const normalizedClientId = this.requireNonEmpty(dto?.clientId, 'clientId').toLowerCase();

    const updated = await this.webChatUserModel
      .findOneAndUpdate(
        {
          webUserId: normalizedWebUserId,
          clientId: normalizedClientId,
          callCredits: { $gt: 0 },
        },
        {
          $inc: { callCredits: -1 },
          $set: { lastSeenAt: new Date() },
        },
        { new: true, lean: true },
      )
      .exec();

    return {
      ok: Boolean(updated),
      callCredits: updated?.callCredits ?? 0,
    };
  }

  private requireNonEmpty(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(`${field} is required`);
    }
    return value.trim();
  }
}
