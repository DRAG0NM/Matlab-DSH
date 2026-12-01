function dsh_run(fname, tok)
%DSH_RUN  在隔离工作区运行一个 .m 脚本，并用哨兵标记包裹输出。
%   由 DSH 的 MATLAB Online 驱动器上传使用。
%   脚本在 runIsolated 的函数工作区中执行，因此脚本内部的 clear 不会
%   影响本函数的 tok 变量，结束哨兵必定会打印。
    beginMark = ['<<<DSH', ':B:', tok, '>>>'];
    endMark = ['<<<DSH', ':E:', tok, '>>>'];
    fprintf('%s\n', beginMark);
    try
        runIsolated(fname);
    catch err
        fprintf('\n[mrun] MATLAB 错误: %s\n', err.message);
    end
    fprintf('\n%s\n', endMark);
end

function runIsolated(fname)
% 脚本在这个函数的工作区里执行；它调用的 clear 只影响这里。
    run(fname);
end
