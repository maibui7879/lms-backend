import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

@Entity('learner_course_reviews')
@Index('UQ_learner_course_review', ['courseId', 'userId'], { unique: true })
export class LearnerCourseReview {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('uuid') courseId!: string;
  @Column('uuid') userId!: string;
  @Column('integer') rating!: number;
  @Column({ type: 'text', default: '' }) comment!: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt!: Date;
}

@Entity('course_moderation_audit')
export class CourseModerationAudit {
  @PrimaryGeneratedColumn('uuid') id!: string;
  @Column('uuid') targetId!: string;
  @Column('uuid') actorId!: string;
  @Column({ type: 'varchar', length: 30 }) action!: string;
  @Column({ type: 'text' }) reason!: string;
  @Column({ type: 'varchar', length: 20 }) previousStatus!: string;
  @Column({ type: 'varchar', length: 20 }) status!: string;
  @CreateDateColumn({ type: 'timestamptz' }) createdAt!: Date;
}
