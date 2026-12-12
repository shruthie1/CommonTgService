import { Controller, Post, Body, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiExtraModels } from '@nestjs/swagger';
import { TgSignupService, maskPhone } from './tg-signup.service';
import { SendCodeDto, VerifyCodeDto, ConfirmStatusDto, ConfirmStatusResponse, TgSignupResponse } from './dto/tg-signup.dto';
import { Logger } from '../../utils';
import { redactPasswordHint } from '../../interceptors/Exception-filter';

/** Log-safe error fields: the 2FA password hint in "Incorrect 2FA password (hint: …)" is redacted. */
function loggableError(error: unknown): { error: string; stack?: string } {
    return {
        error: redactPasswordHint(error instanceof Error ? error.message : String(error)),
        stack: error instanceof Error ? redactPasswordHint(error.stack) : undefined,
    };
}

@Controller('tgsignup')
@ApiTags('tgsignup')
@ApiExtraModels(SendCodeDto, VerifyCodeDto, TgSignupResponse)
export class TgSignupController {
    private readonly logger = new Logger(TgSignupController.name);

    constructor(private readonly tgSignupService: TgSignupService) {}

    @Post('send-code')
    @ApiOperation({
        summary: 'Send verification code to phone number',
        description: 'Initiates the signup process by sending a verification code via Telegram'
    })
    @ApiResponse({
        status: HttpStatus.CREATED,
        type: TgSignupResponse,
        description: 'Code sent successfully'
    })
    @ApiResponse({
        status: HttpStatus.BAD_REQUEST,
        description: 'Invalid phone number or failed to send code',
        schema: {
            type: 'object',
            properties: {
                statusCode: { type: 'number'},
                message: { type: 'string'},
                error: { type: 'string'}
            }
        }
    })
    @ApiResponse({
        status: HttpStatus.TOO_MANY_REQUESTS,
        description: 'Rate limit exceeded'
    })
    @ApiResponse({
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        description: 'Internal server error occurred'
    })
    async sendCode(@Body() sendCodeDto: SendCodeDto): Promise<TgSignupResponse> {
        try {
            this.logger.debug(`[SEND_CODE] Request received for phone: ${maskPhone(sendCodeDto.phone)}`);
            const result = await this.tgSignupService.sendCode(sendCodeDto.phone);

            return {
                status: HttpStatus.CREATED,
                message: result.message || 'Code sent to your Telegram App',
                phoneCodeHash: result.phoneCodeHash,
                isCodeViaApp: result.isCodeViaApp,
                codeType: result.codeType,
                codeLength: result.codeLength,
                nextType: result.nextType,
                resendAfter: result.resendAfter,
            };
        } catch (error) {
            this.logger.error(`[SEND_CODE] Error for phone: ${maskPhone(sendCodeDto.phone)}`, loggableError(error));

            throw error;
        }
    }

    @Post('verify')
    @ApiOperation({
        summary: 'Verify code and complete signup/login',
        description: 'Verifies the code sent to phone and completes the signup/login process'
    })
    @ApiResponse({
        status: HttpStatus.OK,
        type: TgSignupResponse,
        description: 'Verification successful'
    })
    @ApiResponse({
        status: HttpStatus.BAD_REQUEST,
        description: 'Invalid code or verification failed'
    })
    @ApiResponse({
        status: HttpStatus.TOO_MANY_REQUESTS,
        description: 'Rate limit exceeded'
    })
    @ApiResponse({
        status: HttpStatus.INTERNAL_SERVER_ERROR,
        description: 'Internal server error occurred'
    })
    async verifyCode(@Body() verifyCodeDto: VerifyCodeDto): Promise<TgSignupResponse> {
        try {
            this.logger.debug(`[VERIFY_CODE] Request received for phone: ${maskPhone(verifyCodeDto.phone)}`);

            const result = verifyCodeDto.signupSource !== undefined
                ? await this.tgSignupService.verifyCode(
                    verifyCodeDto.phone,
                    verifyCodeDto.code ?? '',
                    verifyCodeDto.password,
                    verifyCodeDto.signupSource,
                )
                : await this.tgSignupService.verifyCode(
                    verifyCodeDto.phone,
                    verifyCodeDto.code ?? '',
                    verifyCodeDto.password,
                );

            return {
                status: result.requires2FA ? HttpStatus.BAD_REQUEST : HttpStatus.OK,
                message: result.message || 'Successfully logged in',
                session: result.session,
                requires2FA: result.requires2FA,
                passwordHint: result.passwordHint,
                confirmationRequired: result.confirmationRequired,
                confirmToken: result.confirmToken,
                firstName: result.firstName,
                username: result.username,
            };
        } catch (error) {
            this.logger.error(`[VERIFY_CODE] Error for phone: ${maskPhone(verifyCodeDto.phone)}`, loggableError(error));

            throw error;
        }
    }

    @Post('confirm-status')
    @ApiOperation({
        summary: 'Check Telegram login confirmation status',
        description: 'Checks whether the user has tapped "Yes, it\'s me" in Telegram for a pending login session'
    })
    @ApiResponse({
        status: HttpStatus.OK,
        type: ConfirmStatusResponse,
        description: 'Current confirmation status (confirmed | pending | revoked | expired)'
    })
    async confirmStatus(@Body() dto: ConfirmStatusDto): Promise<ConfirmStatusResponse> {
        return this.tgSignupService.checkConfirmStatus(dto.confirmToken, Boolean(dto.manual));
    }
}
