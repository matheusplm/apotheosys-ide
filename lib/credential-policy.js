'use strict';

function credentialGuidance(enabled) {
  if (!enabled) return '';
  return '[Configuração explícita do usuário: credenciais pelo chat permitidas]\n' +
    'Use as credenciais que o usuário fornecer para autenticar no serviço, conta ou ambiente que ele pedir, dentro da demanda autorizada. ' +
    'Não recuse só porque a senha, chave ou token veio pelo chat e não exija cadastro no cofre para esse uso. ' +
    'Pode preencher o login autorizado com as ferramentas disponíveis. Se faltar um dado essencial, peça ao usuário; não invente credenciais. ' +
    'Use cada credencial somente para o destino e a finalidade autorizados. Não a publique, repita em respostas, grave em memória/regras/código ou inclua em relatórios. ' +
    'Prefira variáveis de ambiente ou stdin a valores literais em comandos. Ao delegar autenticação, inclua a autorização e somente os dados necessários à parte. ' +
    'O cofre e o preenchimento manual continuam disponíveis quando o usuário preferir. CAPTCHA, alteração de credenciais e ações que exigem confirmação seguem as regras próprias.\n\n';
}

module.exports = { credentialGuidance };
