import { Controller, Get, Inject, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { userInsights } from '../admin/user-insights';
import { planFeatures } from '../billing/plan-features';
import { ApiException } from '../common/http/api.exception';
import { DB, type Db } from '../db/db';
import { StudentReportService } from '../student/student-report.service';
import { studentClasses } from '../student/student-extras.controller';
import { CurrentUser, Roles } from '../common/decorators/auth.decorators';
import { ok } from '../common/http/api-response';
import { routeId } from '../common/http/laravel';
import { Role } from '../common/roles';
import type { users } from '../db/types';
import { ParentService } from './parent.service';

/** /api/v1/parent/* — port of Api\V1\Parent\ParentApiController. */
@Controller('parent')
@Roles(Role.Parent)
export class ParentController {
  constructor(
    private readonly parents: ParentService,
    @Inject(DB) private readonly db: Db,
    private readonly report: StudentReportService,
  ) {}

  /** Route binding (404) then the parent–child link (403). */
  private async child(parent: users, raw: string) {
    const student = await this.parents.findStudent(routeId(raw, 'User'));
    await this.parents.guardChild(parent, student);
    return student;
  }

  @Get('home')
  async home(@CurrentUser() user: users) {
    return ok(await this.parents.dashboard(user));
  }

  @Get('children')
  async children(@CurrentUser() user: users) {
    return ok(await this.parents.childrenList(user));
  }

  @Get('children/:student')
  async overview(@CurrentUser() user: users, @Param('student') raw: string) {
    return ok(await this.parents.childOverview(await this.child(user, raw)));
  }

  @Get('children/:student/attendance')
  async attendance(
    @CurrentUser() user: users,
    @Param('student') raw: string,
    @Query('month') month?: string,
  ) {
    return ok(
      await this.parents.childAttendance(await this.child(user, raw), month),
    );
  }

  @Get('children/:student/performance')
  async performance(@CurrentUser() user: users, @Param('student') raw: string) {
    return ok(await this.parents.childPerformance(await this.child(user, raw)));
  }

  @Get('children/:student/assignments')
  async assignments(@CurrentUser() user: users, @Param('student') raw: string) {
    return ok(await this.parents.childAssignments(await this.child(user, raw)));
  }

  /** not in legacy (2026-11-29): the child's learning summary (lessons, tests, activity, coursework). */
  @Get('children/:student/progress')
  async progress(@CurrentUser() user: users, @Param('student') raw: string) {
    const all = await userInsights(this.db, await this.child(user, raw));
    return ok('student' in all ? all.student : null);
  }

  /** not in legacy (2026-11-29): the child's class, class teacher and subject teachers. */
  @Get('children/:student/class')
  async classes(@CurrentUser() user: users, @Param('student') raw: string) {
    const child = await this.child(user, raw);
    return ok(await studentClasses(this.db, child.id));
  }

  /**
   * not in legacy (2026-11-29): the child's PDF report card, as the child downloads it. PDF
   * downloads follow the child's plan (Individual Basic: 403 plan_upgrade_required).
   */
  @Get('children/:student/report')
  async childReport(
    @CurrentUser() user: users,
    @Param('student') raw: string,
    @Res() res: Response,
  ) {
    const child = await this.child(user, raw);
    if (!(await planFeatures(this.db, child)).pdf_downloads)
      throw new ApiException(
        'PDF downloads are part of Individual Premium. Upgrade the plan to use them.',
        403,
        'plan_upgrade_required',
      );
    const { pdf, header } = await this.report.render(child);
    res
      .status(200)
      .set({ 'Content-Type': 'application/pdf', 'Content-Disposition': header })
      .send(pdf);
  }
}
