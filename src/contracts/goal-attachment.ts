export class GoalAttachmentUnavailable extends Error{}
export const goalTextAttachment=(mime:string)=>/^(?:text\/|application\/(?:json|xml))/i.test(mime);
