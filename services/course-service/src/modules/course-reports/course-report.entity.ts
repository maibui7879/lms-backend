import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export type CourseReportStatus =
  'PENDING' | 'IN_REVIEW' | 'RESOLVED' | 'DISMISSED';

@Entity('course_reports')
@Index('UQ_course_reports_unresolved', ['courseId', 'reporterId'], {
  unique: true,
  where: `status IN ('PENDING', 'IN_REVIEW')`,
})
export class CourseReport {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('uuid') courseId!: string;
  @Column('uuid') reporterId!: string;
  @Column({ type: 'varchar', length: 200 }) reason!: string;
  @Column({ type: 'text', default: '' }) description!: string;
  @Column({ type: 'varchar', length: 20, default: 'PENDING' })
  status!: CourseReportStatus;
  @Column({ type: 'text', nullable: true }) resolution!: string | null;
  @Column({ type: 'uuid', nullable: true }) reviewedBy!: string | null;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
  @Column({ type: 'timestamptz', nullable: true }) resolvedAt!: Date | null;
  @Column({ type: 'integer', default: 1 }) version!: number;
}

@Entity('course_report_actions')
@Index('UQ_course_report_actions_version', ['reportId', 'version'], {
  unique: true,
})
export class CourseReportAction {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('uuid') reportId!: string;
  @Column('uuid') actorId!: string;
  @Column({ type: 'varchar', length: 20 }) fromStatus!: CourseReportStatus;
  @Column({ type: 'varchar', length: 20 }) toStatus!: CourseReportStatus;
  @Column({ type: 'text', nullable: true }) resolution!: string | null;
  @Column('integer') version!: number;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}
