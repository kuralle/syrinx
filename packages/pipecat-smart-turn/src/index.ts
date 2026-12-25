import { PipecatEOSPlugin as PipecatEOSPluginBase } from "./eos-plugin.js";
import { LocalSmartTurnV3Predictor, type SmartTurnPredictor } from "./predictor.js";

export class PipecatEOSPlugin extends PipecatEOSPluginBase {
  constructor(predictor: SmartTurnPredictor = new LocalSmartTurnV3Predictor()) {
    super(predictor);
  }
}

export {
  fuseEndpointDecision,
  latestTranscript,
  scoreSemanticCompleteness,
  type EndpointFusionDecision,
  type SemanticCompletenessLabel,
  type SemanticCompletenessScore,
  type SemanticEndpointFusionConfig,
} from "./semantic-completeness.js";
export { SEMANTIC_LABELED_UTTERANCES, type SemanticLabeledUtterance } from "./semantic-fixtures.js";
export { LocalSmartTurnV3Predictor, type SmartTurnPredictor } from "./predictor.js";
export {
  SmartTurnInteractionPolicy,
  type SmartTurnInteractionPolicyConfig,
} from "./interaction-policy.js";
