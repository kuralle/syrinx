declare const idBrand: unique symbol;

type Branded<Name extends string> = string & { readonly [idBrand]: Name };

export type SessionId = Branded<"SessionId">;
export type TurnId = Branded<"TurnId">;
export type ResponseId = Branded<"ResponseId">;
export type SynthesisAttemptId = Branded<"SynthesisAttemptId">;
export type ExchangeId = Branded<"ExchangeId">;

export const asSessionId = (id: string): SessionId => id as SessionId;
export const asTurnId = (id: string): TurnId => id as TurnId;
export const asResponseId = (id: string): ResponseId => id as ResponseId;
export const asSynthesisAttemptId = (id: string): SynthesisAttemptId => id as SynthesisAttemptId;
export const asExchangeId = (id: string): ExchangeId => id as ExchangeId;
