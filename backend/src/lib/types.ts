import type { TemplateDataType } from "../../../shared/templateVocabulary";

export type FieldDefinition = {
  id: string;
  name: string;
  description: string;
  data_type: TemplateDataType;
};
