/** Where a failure with no caller to return it to is told, such as a journal write after the process lost its storage. */
export type ErrorSink = (what: string) => void;
