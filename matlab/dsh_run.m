function dsh_run(fname, tok, runDir)
%DSH_RUN  在隔离工作区运行一个 .m 脚本，把完整输出写入日志文件。
%   命令行窗口只保留约 900 字符的滚动区，长输出会把开始哨兵挤出去，
%   所以完整输出必须落盘，窗口里只保证"结束哨兵"可见。
%
%   fname  : 要运行的脚本（相对当前文件夹，或绝对路径）
%   tok    : 本次运行的唯一标记
%   runDir : 可选，运行期间临时切换到的目录（脚本与同目录数据文件的常见用法）
%
% 为什么需要 runDir：上传的脚本可能落在 Files 面板的当前目录，而不是 MATLAB 的
% pwd；脚本里用相对路径读同目录的数据文件时会找不到。这里在隔离工作区里临时
% cd 过去，运行结束（含出错）自动恢复原目录，不改变用户会话的当前文件夹。
    if nargin < 3
        runDir = '';
    end
    beginMark = ['<<<DSH', ':B:', tok, '>>>'];
    endMark   = ['<<<DSH', ':E:', tok, '>>>'];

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

        % 窗口里输出摘要：最后若干行 + 结束哨兵
        lines = regexp(out, '\r?\n', 'split');
        lines = lines(~cellfun(@isempty, lines));
        shown = lines(max(1, numel(lines) - 6):end);
        fprintf('%s\n', beginMark);
        fprintf('%s\n', shown{:});
        fprintf(['[dsh_run] 完整输出已写入 ', logName, '（%d 字符）\n'], numel(out));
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

function dsh_runIsolated(fname)
% 脚本在这个函数的工作区里执行；它调用的 clear 只影响这里。
    run(fname);
end
