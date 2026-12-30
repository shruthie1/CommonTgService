import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { UpiAccountsService } from './upi-accounts.service';

const isDry = (v: unknown) => v === '1' || v === 'true';

/**
 * UPI accounts (design upi/DESIGN.md 2026-12-30). New routes only; every route needs the API key (or an allowlisted
 * IP) through the global AuthGuard. Every write takes ?dryRun=1: it returns the QR changes it would make and writes nothing.
 */
@ApiTags('UPI Accounts')
@Controller('upi-accounts')
export class UpiAccountsController {
  constructor(private readonly service: UpiAccountsService) {}

  @Get()
  @ApiOperation({ summary: 'Accounts, ids, today ₹, unassigned clients, last 20 QR moves, warnings' })
  overview() {
    return this.service.overview();
  }

  @Post()
  @ApiOperation({ summary: 'Create an account {code,name,provider,status?,dailyLimit?}' })
  create(@Body() body: any, @Query('dryRun') dryRun?: string) {
    return this.service.createAccount(body, isDry(dryRun));
  }

  @Put('assignments')
  @ApiOperation({ summary: 'Set home ids {homes:{clientId:upiId}} (partial map)' })
  assignments(@Body() body: any, @Query('dryRun') dryRun?: string) {
    return this.service.setAssignments(body, isDry(dryRun));
  }

  @Patch(':code')
  @ApiOperation({ summary: 'Update an account {name?,status?,dailyLimit?}' })
  update(@Param('code') code: string, @Body() body: any, @Query('dryRun') dryRun?: string) {
    return this.service.updateAccount(code, body, isDry(dryRun));
  }

  @Post(':code/ids')
  @ApiOperation({ summary: 'Add a UPI id to an account {upiId,status?}' })
  addId(@Param('code') code: string, @Body() body: any, @Query('dryRun') dryRun?: string) {
    return this.service.addId(code, body, isDry(dryRun));
  }

  @Patch(':code/ids')
  @ApiOperation({ summary: 'Change a UPI id status {upiId,status}' })
  setIdStatus(@Param('code') code: string, @Body() body: any, @Query('dryRun') dryRun?: string) {
    return this.service.setIdStatus(code, body, isDry(dryRun));
  }

  @Get(':code/split')
  @ApiOperation({ summary: 'Suggested homes of the account over its active ids, balanced by 7-day money (writes nothing)' })
  split(@Param('code') code: string) {
    return this.service.split(code);
  }
}
