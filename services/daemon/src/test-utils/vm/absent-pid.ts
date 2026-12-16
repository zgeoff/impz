// one past the largest pid Linux hands out (2^22), so no process holds it and a kill of it reaches
// nothing
export const ABSENT_PID = 4_194_305;
