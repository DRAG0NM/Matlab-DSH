function dsh_run(fname, tok, runDir, cleanupScript)
%DSH_RUN  在隔离工作区运行一个 .m 脚本，把完整输出写入日志文件。
%   命令行窗口只保留约 900 字符的滚动区，长输出会把开始哨兵挤出去，
%   所以完整输出必须落盘，窗口里只保证"结束哨兵"可见。
%
%   fname         : 要运行的脚本（相对当前文件夹，或绝对路径）
%   tok           : 本次运行的唯一标记
%   runDir        : 可选，运行期间临时切换到的目录（脚本与同目录数据文件的常见用法）
%   cleanupScript : 可选，默认 false。为 true 时运行结束后删除本次上传的一次性
%                   脚本（只由驱动在 code 模式传 true；用户自己的 .m 永远不删，
%                   .log 也保留）。失败静默忽略。
%
% 为什么需要 runDir：上传的脚本可能落在 Files 面板的当前目录，而不是 MATLAB 的
% pwd；脚本里用相对路径读同目录的数据文件时会找不到。这里在隔离工作区里临时
% cd 过去，运行结束（含出错）自动恢复原目录，不改变用户会话的当前文件夹。
    if nargin < 3
        runDir = '';
    end
    if nargin < 4
        cleanupScript = false;
    end
    beginMark = ['<<<DSH', ':B:', tok, '>>>'];
    endMark   = ['<<<DSH', ':E:', tok, '>>>'];

    % 清理目标在 pwd 还是原目录时先解析成绝对路径：脚本自己可能 cd 到别处，
    % 运行结束后再按相对路径找会落空。
    scriptPath = '';
    if cleanupScript
        try
            scriptPath = which(fname);
            if isempty(scriptPath)
                d = dir(fname);
                if ~isempty(d)
                    scriptPath = fullfile(d(1).folder, d(1).name);
                end
            end
        catch
            scriptPath = '';
        end
    end

    % 窗口显示预算：.commandWindowView 滚动区实测约 883 字符（FINDINGS §8）。
    % 正文预算按实际打印字符（含每行换行）计，保证整块约 690 以内：
    % 开始哨兵 + 摘要正文（≤560，含换行）+ 落盘提示行 + 结束哨兵 + 提示符。
    % 560/690 已按 883 窗口经验值实测定标：2026-12-08 在 MATLAB Online
    % R2026b（构建 R427387d161、Edge 143）上，300 行短行与单行 1200 字符
    % 两种截断场景里「已省略前面 N 字符」标记都可见，整块没有被窗口裁掉。
    bodyBudget = 560;
    % 单行折行宽度：命令行窗口有单行长度上限（FINDINGS §6.1），超长行先在
    % 约 200 字符处拆开，避免整块被截断。折行只影响窗口显示，.log 仍写原文。
    wrapWidth = 200;

    oldDir = pwd;
    moved = false;
    if ~isempty(runDir)
        try
            cd(runDir);
            moved = true;
        catch
        end
    end
    try
        out = '';
        try
            out = evalc('dsh_runIsolated(fname)');
        catch err
            out = [out sprintf('\n[mrun] MATLAB 错误: %s\n', err.message)]; %#ok<SPRINTFN>
        end

        % 完整输出落盘（UTF-8），供驱动器取回
        [~, stem] = fileparts(fname);
        logName = [stem '.log'];
        fid = fopen(logName, 'w', 'n', 'UTF-8');
        if fid > 0
            fprintf(fid, '%s', out);
            fclose(fid);
        end

        % 窗口里输出摘要：从末尾往前尽量多保留完整行 + 结束哨兵。
        % 截取时省略标记放在摘要第一行，驱动器据此判断"这次确实被截断了"，
        % 不再靠 fullChars 与窗口长度对比去猜（短输出会误报）。
        [shown, omitted] = dsh_windowSummary(out, bodyBudget, wrapWidth);
        fprintf('%s\n', beginMark);
        if omitted > 0
            fprintf('[dsh_run] 已省略前面 %d 字符\n', omitted);
        end
        if ~isempty(shown)
            fprintf('%s\n', shown{:});
        end
        fprintf(['[dsh_run] 完整输出已写入 ', logName, '（%d 字符）\n'], numel(out));
        % 摘要与落盘提示都打完之后再删一次性脚本；删除失败不影响结果（脚本可能被
        % 占用或已被用户移走），所以静默忽略。
        if ~isempty(scriptPath)
            try
                delete(scriptPath);
            catch
            end
        end
        fprintf('\n%s\n', endMark);
    finally
        if moved
            try
                cd(oldDir);
            catch
            end
        end
    end
end

function [shown, omitted] = dsh_windowSummary(out, bodyBudget, wrapWidth)
%DSH_WINDOWSUMMARY  从输出末尾往前挑完整行，生成可放进窗口的摘要。
%   shown   : 逐行打印的 cell（已按 wrapWidth 折行）
%   omitted : 未打印的正文字符数（按 numel 计）；0 表示全文都打印了
%
%   规则：整行加入，不切断行；短输出全部打印；加入下一行会超预算就停止。
%   若连最后一行都放不下，则按字符保留该行尾部并在调用方打省略标记。
    shown = {};
    omitted = 0;
    if isempty(out)
        return;
    end

    raw = regexp(out, '\r?\n', 'split');
    lines = raw(~cellfun(@isempty, raw));   % 空行过滤与旧实现一致，但不丢有内容的行
    if isempty(lines)
        return;
    end

    selected = {};
    used = 0;
    startLine = numel(lines) + 1;
    partial = false;
    for k = numel(lines):-1:1
        % fprintf('%s\n', ...) 还会给每行追加 1 个换行；折行插入的换行已计入
        % dsh_wrappedLen，这里只补每行自己的换行，否则短行很多时整块会超窗。
        cost = dsh_wrappedLen(lines{k}, wrapWidth) + 1;
        if used + cost > bodyBudget
            break;
        end
        selected = [{lines{k}}, selected]; %#ok<AGROW>
        used = used + cost;
        startLine = k;
    end

    if isempty(selected)
        % 一行完整行都放不下：按含换行的字符数保留最后一行尾部（折行后显示）。
        partial = true;
        startLine = numel(lines);
        tail = lines{end};
        keep = min(numel(tail), bodyBudget - 1);
        while keep > 1 && keep + ceil(keep / wrapWidth) > bodyBudget
            keep = keep - 1;
        end
        if keep < 1
            keep = 1;
        end
        selected = {tail(end - keep + 1:end)};
    end

    if startLine == 1 && ~partial
        omitted = 0;   % 全部内容都在窗口里：不打省略标记
    else
        % 未打印 = 原文字符数 - 实际显示的原文（折行只影响窗口，不参与计数）。
        omitted = numel(out) - numel(strjoin(selected, char(10)));
        if omitted < 0
            omitted = 0;
        end
    end

    for k = 1:numel(selected)
        shown = [shown, dsh_wrapLine(selected{k}, wrapWidth)]; %#ok<AGROW>
    end
end

function n = dsh_wrappedLen(line, width)
%DSH_WRAPPEDLEN  一行折行后在窗口里占用的字符数（含插入的换行）。
    n = numel(line);
    if n > width
        n = n + floor((n - 1) / width);
    end
end

function pieces = dsh_wrapLine(line, width)
%DSH_WRAPLINE  把超长行按固定字符数拆成多行（不切断字符）。
    if numel(line) <= width
        pieces = {line};
        return;
    end
    count = ceil(numel(line) / width);
    pieces = cell(1, count);
    for i = 1:count
        pieces{i} = line((i - 1) * width + 1:min(i * width, numel(line)));
    end
end

function dsh_runIsolated(fname)
% 脚本在这个函数的工作区里执行；它调用的 clear 只影响这里。
    run(fname);
end
