export function createMarks() {
  const marks: Record<string, number> = {};
  let last = performance.now();

  const setMark = (step: string): void => {
    const now = performance.now();

    marks[step] = Math.round(now - last);
    last = now;
  };

  // takes the marks that another timer made, as the last mark of this one
  const addMarks = (added: Readonly<Record<string, number>>): void => {
    Object.assign(marks, added);

    last = performance.now();
  };

  return { marks, setMark, addMarks };
}
