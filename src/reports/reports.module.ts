import { Module } from '@nestjs/common';
import {
  AdminReportsController,
  SuperReportsController,
} from './reports.controller';

/** not in legacy (2026-12-05): the Super Admin's and the institution admin's reports. Read-only. */
@Module({ controllers: [SuperReportsController, AdminReportsController] })
export class ReportsModule {}
