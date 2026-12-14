const { randomUUID } = require('node:crypto');
const providers = require('./learning-providers.mock.json');

/** Independent Course snapshots; the learner has eleven published enrollments. */
function elevenCourseProgress() {
  const preserved = new Set(
    Object.values(providers.identity).map(({ id }) => id),
  );
  return Array.from({ length: 11 }, (_, index) => {
    const ids = new Map();
    const copy = (value) =>
      JSON.parse(
        JSON.stringify(value).replace(
          /[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/g,
          (id) => {
            if (preserved.has(id)) return id;
            if (!ids.has(id)) ids.set(id, randomUUID());
            return ids.get(id);
          },
        ),
      );
    const enrollment = copy(providers.course.enrollment);
    const structure = copy(providers.course.structure);
    const course = copy(providers.course.publishedCourse);
    course.title = `PRG-01 PostgreSQL fixture ${index + 1}`;
    const lessons = structure.outline.chapters.flatMap(
      ({ lessons }) => lessons,
    );
    return {
      enrollment,
      structure,
      course,
      lessons,
      firstItem: lessons[0].items[0],
      lastItem: lessons[1].items[0],
      quizItem: lessons[0].items.find(({ type }) => type === 'QUIZ'),
      grades: [
        providers.quiz.chapterAttempt80,
        providers.quiz.attemptGraded,
      ].map((event) => copy(event.payload)),
    };
  });
}

module.exports = { elevenCourseProgress };
