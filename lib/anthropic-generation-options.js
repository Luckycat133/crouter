'use strict';

// One pure configuration/request policy for the OpenAI-compatible adapter.
// A native-default deployment does not consume legacy sampler overrides.
const nonnegative=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const probability=n=>nonnegative(n)&&n<=1;
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const signed=n=>typeof n==='number'&&Number.isFinite(n);
const positiveInteger=n=>Number.isSafeInteger(n)&&n>0;
const zero=n=>n===0?0:n;

const SAMPLERS=[
  {key:'temperature',wire:'temperature',env:'MLX_TEMPERATURE',flag:'--temperature',valid:nonnegative,client:true,fallback:0.7,
    description:'a finite non-negative number'},
  {key:'topP',wire:'top_p',env:'MLX_TOP_P',flag:'--top-p',valid:probability,client:true,probability:true,
    description:'a number from 0 to 1'},
  {key:'topK',wire:'top_k',env:'MLX_TOP_K',valid:integer,client:true,integer:true,
    description:'a non-negative safe integer'},
  {key:'minP',wire:'min_p',env:'MLX_MIN_P',valid:probability,probability:true,
    description:'a number from 0 to 1'},
  {key:'repetitionPenalty',wire:'repetition_penalty',env:'MLX_REPETITION_PENALTY',flag:'--repetition-penalty',
    valid:nonnegative,description:'a finite non-negative number'},
  {key:'presencePenalty',wire:'presence_penalty',env:'MLX_PRESENCE_PENALTY',flag:'--presence-penalty',
    valid:signed,description:'a finite number'},
  {key:'frequencyPenalty',wire:'frequency_penalty',env:'MLX_FREQUENCY_PENALTY',flag:'--frequency-penalty',
    valid:signed,description:'a finite number'},
];
const NAMED_LEVELS=['low','medium','high','xhigh','max'];
const BONSAI='ternary-bonsai-2.5-27b';
const INKLING_IDS=new Set(['inkling-2-mini','inkling-2-mini:latest','inkling-2-mini-unbound-v3']);

function optionValue(argv,flag){
  if(!flag)return undefined;
  const index=argv.indexOf(flag);
  if(index<0)return undefined;
  if(typeof argv[index+1]!=='string')throw Error(flag+' requires a value');
  return argv[index+1];
}
function invalidSampler(spec){
  return Error(spec.env+' must be '+spec.description);
}
function parseSampler(raw,spec){
  if(raw===undefined)return undefined;
  let value=raw;
  if(typeof raw==='string'){
    const text=raw.trim();
    const match=/^([+-]?)(\d+(?:\.\d*)?|\.\d+)(?:e([+-]?\d+))?$/i.exec(text);
    if(!match)throw invalidSampler(spec);
    value=Number(text);
    const body=match[2],dot=body.indexOf('.');
    const fraction=dot<0?0:body.length-dot-1;
    const significant=body.replace('.','').replace(/^0+/,'');
    if(significant){
      // Validate the supplied decimal's category before binary rounding:
      // 7.00000000000000001 is not an integer and 1.00000000000000001 is
      // not a probability within the closed unit interval.
      if(!Number.isFinite(value)||value===0)throw invalidSampler(spec);
      const digits=significant.replace(/0+$/,'');
      const power=Number(match[3]||0)-fraction+significant.length-digits.length;
      if(!Number.isSafeInteger(power))throw invalidSampler(spec);
      if(spec.integer&&power<0)throw invalidSampler(spec);
      const exponent=digits.length+power-1;
      if(spec.probability&&(exponent>0||(exponent===0&&(digits!=='1'||power!==0))))throw invalidSampler(spec);
    }
  }
  if(!spec.valid(value))throw invalidSampler(spec);
  return zero(value);
}
function parseOutputOverride(raw){
  if(raw===undefined)return undefined;
  const value=typeof raw==='string'&&/^[1-9][0-9]*$/.test(raw)?Number(raw):raw;
  if(!positiveInteger(value))throw Error('MLX_MAX_OUTPUT_TOKENS must be a positive integer');
  return value;
}
function knownNamedModel(model){return model===BONSAI||INKLING_IDS.has(model);}
function namedEffort(model,value,label){
  const effort=typeof value==='string'?value.trim().toLowerCase():'';
  if(!NAMED_LEVELS.includes(effort))throw Error(label+' must be low, medium, high, xhigh or max for this local model');
  return model===BONSAI&&['high','xhigh','max'].includes(effort)?'xhigh':effort;
}
function configuredEffort(model,value){
  if(value==null||typeof value==='string'&&!value.trim())return undefined;
  if(knownNamedModel(model))return namedEffort(model,value,'MLX_REASONING_EFFORT');
  if(typeof value!=='string')throw Error('MLX_REASONING_EFFORT must be a named string');
  // Other native templates may define their own vocabulary. Do not map a
  // custom deployment value using a different model's named levels.
  return value.trim();
}
function requestEffort(request,config){
  if(!knownNamedModel(config.model)||request.model!==config.model)return undefined;
  const outputConfig=request.output_config;
  if(!outputConfig||typeof outputConfig!=='object'||!Object.hasOwn(outputConfig,'effort'))return undefined;
  return namedEffort(config.model,outputConfig.effort,'output_config.effort');
}
function resolveGenerationOptions(argv,env,inheritDefaults,model){
  const result={outputOverride:undefined,reasoningEffort:undefined};
  for(const spec of SAMPLERS)result[spec.key]=undefined;
  if(inheritDefaults)return result;
  result.outputOverride=parseOutputOverride(env.MLX_MAX_OUTPUT_TOKENS);
  for(const spec of SAMPLERS){
    const raw=optionValue(argv,spec.flag)??env[spec.env];
    result[spec.key]=parseSampler(raw,spec);
  }
  result.reasoningEffort=configuredEffort(model,env.MLX_REASONING_EFFORT);
  return result;
}
function explicitSampler(request,spec){
  return spec.client&&spec.valid(request[spec.wire])?zero(request[spec.wire]):undefined;
}
function deploymentSampler(config,spec){
  const value=config[spec.key];
  if(value===undefined)return undefined;
  // Programmatic configurations are already typed; enforce the same
  // numerical contract without re-coercing a string or container.
  if(!spec.valid(value))throw invalidSampler(spec);
  return zero(value);
}
function applyGenerationParams(converted,request,config){
  const inherited=Boolean(config.inheritDefaults);
  if(inherited){
    if(positiveInteger(request.max_tokens))converted.max_tokens=request.max_tokens;
    if(['enabled','disabled','adaptive'].includes(request.thinking?.type)){
      converted.chat_template_kwargs={enable_thinking:request.thinking.type!=='disabled'};
    }
  }else{
    const override=config.outputOverride;
    if(override!==undefined&&!positiveInteger(override))throw Error('MLX_MAX_OUTPUT_TOKENS must be a positive integer');
    converted.max_tokens=override??request.max_tokens??65536;
    converted.chat_template_kwargs={enable_thinking:request.thinking?.type!=='disabled'};
  }
  for(const spec of SAMPLERS){
    const explicit=explicitSampler(request,spec);
    const value=inherited?explicit:deploymentSampler(config,spec)??explicit??spec.fallback;
    if(value!==undefined)converted[spec.wire]=value;
  }
  // A variable-model deployment defers model-specific vocabulary until
  // the selected public model is known. Do not map a different template's
  // explicit legacy setting through the startup model's named levels.
  const effortModel=config.allowAnyModel&&!config.upstreamModel&&request.model!==config.model
    ?undefined:config.model;
  const deployment=inherited?undefined:configuredEffort(effortModel,config.reasoningEffort);
  const effort=requestEffort(request,config)??deployment;
  if(effort!==undefined){
    converted.reasoning_effort=effort;
    converted.chat_template_kwargs={...converted.chat_template_kwargs,reasoning_effort:effort};
  }
}

module.exports={resolveGenerationOptions,applyGenerationParams};
