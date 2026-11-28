import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as nodemailer from 'nodemailer';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: nodemailer.Transporter;

  constructor(private readonly config: ConfigService) {
    const port = Number(this.config.get<string>('SMTP_PORT', '587'));
    const connectionTimeout = Number(
      this.config.get<string>('SMTP_CONNECTION_TIMEOUT_MS', '5000'),
    );
    const greetingTimeout = Number(
      this.config.get<string>('SMTP_GREETING_TIMEOUT_MS', '5000'),
    );
    const socketTimeout = Number(
      this.config.get<string>('SMTP_SOCKET_TIMEOUT_MS', '10000'),
    );

    this.transporter = nodemailer.createTransport({
      host: this.config.get<string>('SMTP_HOST', 'smtp.gmail.com'),
      port,
      secure: port === 465,
      connectionTimeout,
      greetingTimeout,
      socketTimeout,
      auth: {
        user: this.config.get<string>('SMTP_USER'),
        pass: this.config.get<string>('SMTP_PASS'),
      },
    });
  }

  async sendOtpEmail(
    toEmail: string,
    fullName: string,
    otpCode: string,
    ttlMinutes: number,
  ): Promise<void> {
    const from = this.config.get<string>('SMTP_USER');
    try {
      await this.transporter.sendMail({
        from: `"LMS Support" <${from}>`,
        to: toEmail,
        subject: `[LMS] Mã xác minh tài khoản của bạn: ${otpCode}`,
        html: `
          <div style="font-family: Arial, sans-serif; line-height: 1.6;">
            <h2>Xin chào ${fullName},</h2>
            <p>Mã OTP xác minh đăng ký tài khoản LMS của bạn là:</p>
            <div style="font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #2563eb; margin: 16px 0;">
              ${otpCode}
            </div>
            <p>Mã này có hiệu lực trong <b>${ttlMinutes} phút</b>. Vui lòng không chia sẻ mã cho bất kỳ ai.</p>
          </div>
        `,
      });
    } catch (error) {
      this.logger.error(`Failed to send OTP email to ${toEmail}`, error);
      throw error;
    }
  }

  async sendPasswordResetEmail(
    to: string,
    displayName: string,
    otpCode: string,
    ttlMinutes: number,
  ): Promise<void> {
    const from = this.config.get<string>('SMTP_USER');
    try {
      await this.transporter.sendMail({
        from: `"LMS Support" <${from}>`,
        to,
        subject: '[LMS] Mã xác nhận đặt lại mật khẩu',
        html: `
          <div style="font-family: Arial, sans-serif; line-height: 1.6;">
            <p>Xin chào <b>${displayName}</b>,</p>
            <p>Mã OTP đặt lại mật khẩu của bạn là: <b style="font-size:20px">${otpCode}</b></p>
            <p>Mã có hiệu lực trong <b>${ttlMinutes} phút</b>. Nếu bạn không yêu cầu đặt lại mật khẩu, hãy bỏ qua email này.</p>
          </div>
        `,
      });
    } catch (error) {
      this.logger.error(`Failed to send password reset email to ${to}`, error);
      throw error;
    }
  }
}
