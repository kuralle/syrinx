declare const idBrand: unique symbol;

type Branded<Name extends string> = string & { readonly [idBrand]: Name };
export type TurnId = Branded<"TurnId">;
export type ResponseId = Branded<"ResponseId">;
export type ExchangeId = Branded<"ExchangeId">;
export const asTurnId = (id: string): TurnId => id as TurnId;
export const asResponseId = (id: string): ResponseId => id as ResponseId;
export const asExchangeId = (id: string): ExchangeId => id as ExchangeId;
