import { PasswordResetService } from './password-reset.service';
import { Module } from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { LoginAudit } from './login-audit.service';
import { SessionCleanup } from './session-cleanup';
import { TokenService } from './token.service';
import { StudentInviteService } from './student-invite.service';
import { WebHandoffService } from './web-handoff.service';

@Module({
  controllers: [AuthController],
  providers: [
    PasswordResetService,
    AuthService,
    TokenService,
    WebHandoffService,
    StudentInviteService,
    SessionCleanup,
    LoginAudit,
  ],
  exports: [
    AuthService,
    TokenService,
    StudentInviteService,
    LoginAudit,
    PasswordResetService,
  ],
})
export class AuthModule {}
